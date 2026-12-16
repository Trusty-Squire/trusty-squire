// Broker-level human takeover coalescing per `(accountId, profileId, registrableOrigin)`.
//
// When two concurrent agent sessions on the same account and shared browser
// profile both hit an auth wall on the same site (e.g. `accounts.google.com`
// and `mail.google.com`), the broker reserves the key synchronously BEFORE
// starting a live share, starts ONE live share, creates ONE authenticated
// takeover relay attempt, and sends ONE user notification. Coalesced callers
// skip starting a duplicate share, receive the active relay metadata, and can
// await the owner session's handback completion.

import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { getDomain } from "tldts";
import type {
  HumanTakeoverNotificationInput,
  HumanTakeoverNotificationResult,
} from "../../api-client.js";

/**
 * Derive a normalized public-suffix-aware registrable origin key (`eTLD+1`,
 * respecting private PSL domains such as `github.io` / `vercel.app`, or
 * `host:port` for loopback / IP literals) from a broker-authoritative CDP
 * origin URL.
 */
export function deriveRegistrableOrigin(originOrUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(originOrUrl);
  } catch {
    return originOrUrl.trim().toLowerCase() || "unknown";
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || isIP(host) !== 0) {
    return parsed.port.length > 0 ? `${host}:${parsed.port}` : host;
  }
  const registrable = getDomain(host, { allowPrivateDomains: true });
  return registrable ?? (parsed.port.length > 0 ? `${host}:${parsed.port}` : host);
}

export interface TakeoverApiAdapter {
  notifyHumanTakeover(
    input: HumanTakeoverNotificationInput,
    signal?: AbortSignal,
  ): Promise<HumanTakeoverNotificationResult>;
  updateTakeoverUpstream(
    attemptId: string,
    sessionId: string,
    upstreamTicketUrl: string,
    expiresAt?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  revokeTakeover(
    attemptId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly revoked: boolean } | void>;
}

export interface CoordinatedShareStarted {
  readonly url: string;
  readonly expiresAt: string;
  readonly control: "agent" | "human";
  readonly foreground?: {
    readonly tabActivated: boolean;
    readonly focused: boolean;
    readonly mode: "headed" | "headless" | "remote" | "unknown";
  };
}

export interface AcquireTakeoverRequest {
  readonly accountId: string;
  readonly profileId: string;
  readonly sessionId: string;
  readonly realOrigin: string;
  readonly service: string;
  readonly quotedReason?: string;
  readonly notifyChannel: "none" | "auto" | "telegram" | "email";
  readonly api: TakeoverApiAdapter | null;
  readonly startShare: () => Promise<CoordinatedShareStarted>;
  readonly signal?: AbortSignal;
}

export interface CoordinatedTakeoverResult {
  readonly ownerSessionId: string;
  readonly share: CoordinatedShareStarted;
  readonly attemptId?: string;
  readonly relayUrl?: string;
  readonly realOrigin: string;
  readonly registrableOrigin: string;
  readonly coalesced: boolean;
  readonly sent: boolean;
  /** True when the owner's share ended / handed back before this call finished. */
  readonly ended: boolean;
  readonly expiresAt: string;
  readonly waitForCompletion: (signal?: AbortSignal) => Promise<void>;
}

export interface CoordinatedTakeoverRequest {
  readonly accountId?: string;
  readonly profileId: string;
  readonly sessionId: string;
  readonly realOrigin: string;
  readonly service: string;
  readonly upstreamTicketUrl: string;
  readonly expiresAt: string;
  readonly quotedReason?: string;
  readonly notifyChannel: "none" | "auto" | "telegram" | "email";
  readonly api: TakeoverApiAdapter;
  readonly signal?: AbortSignal;
}

interface ActiveCoalescedTakeover {
  readonly key: string;
  readonly ownerSessionId: string;
  readonly profileId: string;
  readonly realOrigin: string;
  readonly registrableOrigin: string;
  api: TakeoverApiAdapter | null;
  ready: Promise<void>;
  notifyPromise: Promise<unknown> | null;
  readonly notifyAbort: AbortController;
  pendingAttemptId?: string;
  pendingNotifyApi: TakeoverApiAdapter | null;
  share: CoordinatedShareStarted | null;
  attemptId?: string;
  relayUrl?: string;
  expiresAtMs: number;
  expiresAt: string;
  starting: boolean;
  completed: boolean;
  readonly waiters: Set<() => void>;
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  ...signals: ReadonlyArray<AbortSignal | undefined>
): Promise<T> {
  const activeSignals = signals.filter((s): s is AbortSignal => s !== undefined);
  if (activeSignals.length === 0) return promise;
  for (const s of activeSignals) {
    if (s.aborted) return Promise.reject(s.reason ?? new Error("takeover_aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanups: Array<() => void> = [];
    const cleanupAll = (): void => {
      for (const fn of cleanups) fn();
    };
    for (const s of activeSignals) {
      const onAbort = (): void => {
        cleanupAll();
        reject(s.reason ?? new Error("takeover_aborted"));
      };
      s.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => s.removeEventListener("abort", onAbort));
    }
    promise.then(
      (value) => {
        cleanupAll();
        resolve(value);
      },
      (error: unknown) => {
        cleanupAll();
        reject(error);
      },
    );
  });
}

const DEFAULT_REVOKE_TIMEOUT_MS = 2_000;

export class BrokerTakeoverCoordinator {
  private readonly activeByKey = new Map<string, ActiveCoalescedTakeover>();
  private readonly activeBySession = new Map<string, ActiveCoalescedTakeover>();
  private readonly now: () => number;
  private readonly revokeTimeoutMs: number;

  constructor(options: { readonly now?: () => number; readonly revokeTimeoutMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.revokeTimeoutMs = Math.max(10, options.revokeTimeoutMs ?? DEFAULT_REVOKE_TIMEOUT_MS);
  }

  private makeKey(accountId: string, profileId: string, registrableOrigin: string): string {
    return `${accountId}::${profileId}::${registrableOrigin}`;
  }

  private isEntryEnded(entry: ActiveCoalescedTakeover): boolean {
    return (
      entry.completed ||
      this.activeBySession.get(entry.ownerSessionId) !== entry ||
      (entry.share !== null && entry.expiresAtMs <= this.now())
    );
  }

  private buildEndedResult(
    entry: ActiveCoalescedTakeover,
    share: CoordinatedShareStarted,
    coalesced: boolean,
  ): CoordinatedTakeoverResult {
    return {
      ownerSessionId: entry.ownerSessionId,
      share: { ...share, control: "agent" },
      realOrigin: entry.realOrigin,
      registrableOrigin: entry.registrableOrigin,
      coalesced,
      sent: false,
      ended: true,
      expiresAt: entry.expiresAt,
      waitForCompletion: () => Promise.resolve(),
    };
  }

  private async revokeAttempt(
    api: TakeoverApiAdapter,
    attemptId: string,
    sessionId: string,
    reason: string,
  ): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error("revoke_timeout");
        controller.abort(err);
        reject(err);
      }, this.revokeTimeoutMs);
      timer.unref();
    });
    try {
      const result = await Promise.race([
        api.revokeTakeover(attemptId, sessionId, controller.signal),
        timeoutPromise,
      ]);
      if (result !== undefined && result.revoked === true) {
        process.stderr.write(
          `[browser-broker] revoked takeover ${attemptId} reason=${reason} session=${sessionId}\n`,
        );
      } else {
        process.stderr.write(
          `[browser-broker] takeover revoke no-op ${attemptId} reason=${reason} session=${sessionId} revoked=false\n`,
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `[browser-broker] revoke takeover failed ${attemptId} reason=${reason} session=${sessionId} error=${msg}\n`,
      );
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  getActiveForSession(sessionId: string): {
    readonly attemptId?: string;
    readonly expiresAtMs: number;
    readonly expiresAt: string;
  } | null {
    this.pruneExpired();
    const entry = this.activeBySession.get(sessionId);
    if (entry === undefined || entry.completed || entry.starting) return null;
    return {
      ...(entry.attemptId !== undefined ? { attemptId: entry.attemptId } : {}),
      expiresAtMs: entry.expiresAtMs,
      expiresAt: entry.expiresAt,
    };
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [key, entry] of this.activeByKey.entries()) {
      if (entry.completed || (entry.share !== null && entry.expiresAtMs <= nowMs)) {
        this.activeByKey.delete(key);
        if (this.activeBySession.get(entry.ownerSessionId) === entry) {
          this.activeBySession.delete(entry.ownerSessionId);
        }
        entry.completed = true;
        entry.notifyAbort.abort(new Error("takeover_ended"));
        for (const wake of entry.waiters) wake();
        entry.waiters.clear();
      }
    }
  }

  /**
   * Synchronously reserve `(accountId, profileId, registrableOrigin)` BEFORE
   * starting a live share or registering a relay attempt. Concurrent callers on
   * the same key coalesce onto the in-flight owner entry without starting a
   * second share or sending a second notification, and wait on the owner's
   * startup and handback.
   */
  async acquireOrCoalesce(req: AcquireTakeoverRequest): Promise<CoordinatedTakeoverResult> {
    this.pruneExpired();
    const registrableOrigin = deriveRegistrableOrigin(req.realOrigin);
    const key = this.makeKey(req.accountId, req.profileId, registrableOrigin);
    const existing = this.activeByKey.get(key);

    if (existing !== undefined && !existing.completed) {
      await awaitWithAbort(existing.ready, req.signal);
      if (existing.share === null) {
        throw new Error("takeover_owner_failed");
      }
      if (this.isEntryEnded(existing)) {
        return this.buildEndedResult(existing, existing.share, true);
      }
      // If the existing share was started with `notify: "none"` (no relay
      // notification yet) and this caller requests a notification, upgrade the
      // existing share once so the requested notification is never silently dropped.
      // Fence notification completion against the owner's share lifecycle: if the
      // owner hands back while the API request is in flight, immediately revoke
      // the dead attempt and return an ended-share result.
      let upgradedSent = false;
      if (
        existing.attemptId === undefined &&
        req.notifyChannel !== "none" &&
        req.api !== null
      ) {
        if (existing.notifyPromise === null) {
          const upgradeApi = req.api;
          const shareForNotify = existing.share;
          const clientAttemptId = randomBytes(16).toString("base64url");
          existing.pendingAttemptId = clientAttemptId;
          existing.pendingNotifyApi = upgradeApi;
          // Do NOT abort the HTTP registration request on handback: keep its
          // response available so any attempt reserved on the API (even if
          // coalesced onto another ID or arriving after an early revoke) is
          // guaranteed to be revoked once the response returns. Waiting callers
          // still wake immediately via `existing.notifyAbort.signal`.
          const notifyTask = (async (): Promise<boolean> => {
            let res: HumanTakeoverNotificationResult;
            try {
              res = await upgradeApi.notifyHumanTakeover({
                prompt_kind: "human_takeover",
                attempt_id: clientAttemptId,
                service: req.service,
                profile_id: existing.profileId,
                session_id: existing.ownerSessionId,
                registrable_origin: existing.registrableOrigin,
                real_origin: existing.realOrigin,
                upstream_ticket_url: shareForNotify.url,
                expires_at: existing.expiresAt,
                notify_channel: req.notifyChannel,
                ...(req.quotedReason !== undefined && req.quotedReason.length > 0
                  ? { quoted_reason: req.quotedReason }
                  : {}),
              });
            } catch (error) {
              if (this.isEntryEnded(existing)) {
                // Best-effort cleanup if the server reserved `clientAttemptId`
                // before the HTTP transport errored.
                await this.revokeAttempt(
                  upgradeApi,
                  clientAttemptId,
                  existing.ownerSessionId,
                  "takeover_ended_during_upgrade_notify",
                );
                return false;
              }
              throw error;
            }
            if (this.isEntryEnded(existing)) {
              // Owner handed back while notification was pending — revoke the
              // reserved attempt (and our clientAttemptId if distinct) so a
              // dead handoff link can never be redeemed.
              await this.revokeAttempt(
                upgradeApi,
                res.attempt_id,
                existing.ownerSessionId,
                "takeover_ended_during_upgrade_notify",
              );
              if (res.attempt_id !== clientAttemptId) {
                await this.revokeAttempt(
                  upgradeApi,
                  clientAttemptId,
                  existing.ownerSessionId,
                  "takeover_ended_during_upgrade_notify",
                );
              }
              return false;
            }
            existing.api = upgradeApi;
            existing.attemptId = res.attempt_id;
            existing.relayUrl = res.relay_url;
            existing.expiresAt = res.expires_at;
            const parsedExp = Date.parse(res.expires_at);
            if (Number.isFinite(parsedExp)) {
              existing.expiresAtMs = parsedExp;
            }
            return res.sent;
          })().finally(() => {
            if (existing.pendingAttemptId === clientAttemptId) {
              delete existing.pendingAttemptId;
              existing.pendingNotifyApi = null;
            }
            existing.notifyPromise = null;
          });
          // Prevent unhandled rejection if caller stops awaiting before notifyTask settles.
          notifyTask.catch(() => undefined);
          existing.notifyPromise = notifyTask;
          try {
            upgradedSent = await awaitWithAbort(
              notifyTask,
              req.signal,
              existing.notifyAbort.signal,
            );
          } catch (error) {
            if (this.isEntryEnded(existing)) {
              return this.buildEndedResult(existing, existing.share, true);
            }
            throw error;
          }
        } else {
          try {
            await awaitWithAbort(
              existing.notifyPromise,
              req.signal,
              existing.notifyAbort.signal,
            );
          } catch (error) {
            if (this.isEntryEnded(existing)) {
              return this.buildEndedResult(existing, existing.share, true);
            }
            throw error;
          }
        }
      }
      if (this.isEntryEnded(existing)) {
        return this.buildEndedResult(existing, existing.share, true);
      }
      return {
        ownerSessionId: existing.ownerSessionId,
        share: existing.share,
        ...(existing.attemptId !== undefined ? { attemptId: existing.attemptId } : {}),
        ...(existing.relayUrl !== undefined ? { relayUrl: existing.relayUrl } : {}),
        realOrigin: existing.realOrigin,
        registrableOrigin: existing.registrableOrigin,
        coalesced: true,
        sent: upgradedSent,
        ended: false,
        expiresAt: existing.expiresAt,
        waitForCompletion: (waitSignal?: AbortSignal) => this.waitForEntry(existing, waitSignal),
      };
    }

    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Prevent unhandled rejections if no waiter attached before failure.
    ready.catch(() => undefined);

    const prevForSession = this.activeBySession.get(req.sessionId);
    if (prevForSession !== undefined && prevForSession.key !== key && !prevForSession.completed) {
      await this.completeForSession(req.sessionId, { revoke: true, reason: "replaced" }).catch(
        () => undefined,
      );
    }

    const entry: ActiveCoalescedTakeover = {
      key,
      ownerSessionId: req.sessionId,
      profileId: req.profileId,
      realOrigin: req.realOrigin,
      registrableOrigin,
      api: req.api,
      ready,
      notifyPromise: null,
      notifyAbort: new AbortController(),
      pendingNotifyApi: null,
      share: null,
      expiresAt: new Date(this.now() + 10 * 60_000).toISOString(),
      expiresAtMs: this.now() + 10 * 60_000,
      starting: true,
      completed: false,
      waiters: new Set(),
    };
    // Reserve synchronously BEFORE any `await` so concurrent callers coalesce.
    this.activeByKey.set(key, entry);
    this.activeBySession.set(req.sessionId, entry);

    let sent = false;
    let serverDeduped = false;
    let preserveLiveEntryOnError = false;
    try {
      const started = await req.startShare();
      entry.starting = false;
      entry.share = started;
      entry.expiresAt = started.expiresAt;
      const shareExpMs = Date.parse(started.expiresAt);
      if (Number.isFinite(shareExpMs)) {
        entry.expiresAtMs = shareExpMs;
      }

      if (req.api !== null && req.notifyChannel !== "none") {
        const initialApi = req.api;
        const clientAttemptId = randomBytes(16).toString("base64url");
        entry.pendingAttemptId = clientAttemptId;
        entry.pendingNotifyApi = initialApi;
        const initialNotifyTask = initialApi
          .notifyHumanTakeover({
            prompt_kind: "human_takeover",
            attempt_id: clientAttemptId,
            service: req.service,
            profile_id: req.profileId,
            session_id: req.sessionId,
            registrable_origin: registrableOrigin,
            real_origin: req.realOrigin,
            upstream_ticket_url: started.url,
            expires_at: started.expiresAt,
            notify_channel: req.notifyChannel,
            ...(req.quotedReason !== undefined && req.quotedReason.length > 0
              ? { quoted_reason: req.quotedReason }
              : {}),
          })
          .then(
            async (res) => {
              if (this.isEntryEnded(entry)) {
                await this.revokeAttempt(
                  initialApi,
                  res.attempt_id,
                  entry.ownerSessionId,
                  "takeover_ended_during_notify",
                );
                if (res.attempt_id !== clientAttemptId) {
                  await this.revokeAttempt(
                    initialApi,
                    clientAttemptId,
                    entry.ownerSessionId,
                    "takeover_ended_during_notify",
                  );
                }
                return null;
              }
              entry.api = initialApi;
              entry.attemptId = res.attempt_id;
              entry.relayUrl = res.relay_url;
              entry.expiresAt = res.expires_at;
              const parsedExp = Date.parse(res.expires_at);
              if (Number.isFinite(parsedExp)) {
                entry.expiresAtMs = parsedExp;
              }
              return res;
            },
            async (error) => {
              if (this.isEntryEnded(entry)) {
                await this.revokeAttempt(
                  initialApi,
                  clientAttemptId,
                  entry.ownerSessionId,
                  "takeover_ended_during_notify",
                );
                return null;
              }
              throw error;
            },
          )
          .finally(() => {
            if (entry.pendingAttemptId === clientAttemptId) {
              delete entry.pendingAttemptId;
              entry.pendingNotifyApi = null;
            }
            if (entry.notifyPromise === initialNotifyTask) {
              entry.notifyPromise = null;
            }
          });
        initialNotifyTask.catch(() => undefined);
        entry.notifyPromise = initialNotifyTask;

        let res: HumanTakeoverNotificationResult | null = null;
        try {
          res = await awaitWithAbort(initialNotifyTask, req.signal, entry.notifyAbort.signal);
        } catch (error) {
          if (!this.isEntryEnded(entry)) {
            if (req.signal?.aborted) {
              preserveLiveEntryOnError = true;
            }
            throw error;
          }
        }
        if (this.isEntryEnded(entry)) {
          resolveReady();
          return this.buildEndedResult(entry, started, false);
        }
        if (res !== null) {
          sent = res.sent;
          serverDeduped = res.deduped === true;
        }
      }

      if (this.isEntryEnded(entry)) {
        resolveReady();
        return this.buildEndedResult(entry, started, false);
      }

      resolveReady();
      return {
        ownerSessionId: entry.ownerSessionId,
        share: started,
        ...(entry.attemptId !== undefined ? { attemptId: entry.attemptId } : {}),
        ...(entry.relayUrl !== undefined ? { relayUrl: entry.relayUrl } : {}),
        realOrigin: entry.realOrigin,
        registrableOrigin: entry.registrableOrigin,
        coalesced: serverDeduped,
        sent,
        ended: false,
        expiresAt: entry.expiresAt,
        waitForCompletion: (waitSignal?: AbortSignal) => this.waitForEntry(entry, waitSignal),
      };
    } catch (error) {
      if (preserveLiveEntryOnError) {
        resolveReady();
        throw error;
      }
      if (this.activeByKey.get(key) === entry) {
        this.activeByKey.delete(key);
      }
      if (this.activeBySession.get(req.sessionId) === entry) {
        this.activeBySession.delete(req.sessionId);
      }
      entry.completed = true;
      for (const wake of entry.waiters) wake();
      entry.waiters.clear();
      rejectReady(error);
      throw error;
    }
  }

  /**
   * Direct registration/coalescing helper when a live share URL already exists
   * (reserves synchronously before calling the API so concurrent callers never
   * race past the in-memory entry).
   */
  async registerOrCoalesce(req: CoordinatedTakeoverRequest): Promise<{
    readonly attemptId: string;
    readonly relayUrl: string;
    readonly realOrigin: string;
    readonly registrableOrigin: string;
    readonly coalesced: boolean;
    readonly sent: boolean;
    readonly expiresAt: string;
    readonly waitForCompletion: (signal?: AbortSignal) => Promise<void>;
  }> {
    const acquired = await this.acquireOrCoalesce({
      accountId: req.accountId ?? "default-account",
      profileId: req.profileId,
      sessionId: req.sessionId,
      realOrigin: req.realOrigin,
      service: req.service,
      ...(req.quotedReason !== undefined ? { quotedReason: req.quotedReason } : {}),
      notifyChannel: req.notifyChannel,
      api: req.api,
      startShare: async () => ({
        url: req.upstreamTicketUrl,
        expiresAt: req.expiresAt,
        control: "human",
      }),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
    return {
      attemptId: acquired.attemptId ?? "",
      relayUrl: acquired.relayUrl ?? "",
      realOrigin: acquired.realOrigin,
      registrableOrigin: acquired.registrableOrigin,
      coalesced: acquired.coalesced,
      sent: acquired.sent,
      expiresAt: acquired.expiresAt,
      waitForCompletion: acquired.waitForCompletion,
    };
  }

  private waitForEntry(entry: ActiveCoalescedTakeover, signal?: AbortSignal): Promise<void> {
    if (entry.completed) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("cancelled"));
    }
    return new Promise<void>((resolve, reject) => {
      const onComplete = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        entry.waiters.delete(onComplete);
        reject(signal?.reason ?? new Error("cancelled"));
      };
      entry.waiters.add(onComplete);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async updateUpstreamForSession(
    sessionId: string,
    upstreamTicketUrl: string,
    expiresAt?: string,
  ): Promise<void> {
    const entry = this.activeBySession.get(sessionId);
    if (entry === undefined || entry.completed) return;
    if (entry.share !== null) {
      entry.share = {
        ...entry.share,
        url: upstreamTicketUrl,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
    }
    if (expiresAt !== undefined) {
      entry.expiresAt = expiresAt;
      const parsedExp = Date.parse(expiresAt);
      if (Number.isFinite(parsedExp)) entry.expiresAtMs = parsedExp;
    }
    if (entry.api !== null && entry.attemptId !== undefined) {
      await entry.api
        .updateTakeoverUpstream(entry.attemptId, entry.ownerSessionId, upstreamTicketUrl, expiresAt)
        .catch(() => undefined);
    }
  }

  async completeForSession(
    sessionId: string,
    options: { readonly revoke?: boolean; readonly reason?: string } = {},
  ): Promise<void> {
    const entry = this.activeBySession.get(sessionId);
    if (entry === undefined || entry.starting) return;
    this.activeBySession.delete(sessionId);
    if (this.activeByKey.get(entry.key) === entry) {
      this.activeByKey.delete(entry.key);
    }
    entry.completed = true;
    entry.notifyAbort.abort(new Error("takeover_ended"));
    for (const wake of entry.waiters) wake();
    entry.waiters.clear();
    const reason = options.reason ?? "unspecified";
    if (options.revoke !== false) {
      const revokes: Array<Promise<void>> = [];
      if (entry.api !== null && entry.attemptId !== undefined) {
        revokes.push(this.revokeAttempt(entry.api, entry.attemptId, entry.ownerSessionId, reason));
      }
      if (
        entry.pendingNotifyApi !== null &&
        entry.pendingAttemptId !== undefined &&
        entry.pendingAttemptId !== entry.attemptId
      ) {
        revokes.push(
          this.revokeAttempt(
            entry.pendingNotifyApi,
            entry.pendingAttemptId,
            entry.ownerSessionId,
            reason,
          ),
        );
      }
      if (revokes.length > 0) {
        await Promise.all(revokes);
      }
    } else if (entry.attemptId !== undefined) {
      process.stderr.write(
        `[browser-broker] takeover ended ${entry.attemptId} reason=${reason} session=${entry.ownerSessionId}\n`,
      );
    }
  }
}
