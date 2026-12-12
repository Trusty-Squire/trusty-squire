// Broker-level human takeover coalescing per `(profile, registrableOrigin)`.
//
// When two concurrent agent sessions on the same shared profile both hit an
// auth wall on the same site (e.g. `accounts.google.com` / `google.com`), the
// broker creates ONE authenticated takeover relay attempt and sends ONE user
// notification instead of spamming duplicate links and pings. Coalesced waiter
// sessions receive the active relay metadata and can await handback completion.

import { isIP } from "node:net";
import type {
  HumanTakeoverNotificationInput,
  HumanTakeoverNotificationResult,
} from "../../api-client.js";

/**
 * Derive a normalized registrable origin key (`eTLD+1` heuristic or `host:port`
 * for IP/localhost) from a broker-authoritative CDP origin URL.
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
  const parts = host.split(".").filter((p) => p.length > 0);
  if (parts.length <= 2) return host;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  // Common 2-label public suffixes (co.uk, com.au, co.jp, etc.).
  const twoLabelSuffixes = new Set([
    "co.uk",
    "org.uk",
    "ac.uk",
    "com.au",
    "net.au",
    "co.jp",
    "ne.jp",
    "or.jp",
    "com.br",
    "com.cn",
    "co.in",
    "com.sg",
    "co.nz",
  ]);
  if (twoLabelSuffixes.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

export interface TakeoverApiAdapter {
  notifyHumanTakeover(
    input: HumanTakeoverNotificationInput,
    signal?: AbortSignal,
  ): Promise<HumanTakeoverNotificationResult>;
  updateTakeoverUpstream(
    attemptId: string,
    upstreamTicketUrl: string,
    expiresAt?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  revokeTakeover(attemptId: string, signal?: AbortSignal): Promise<void>;
}

export interface CoordinatedTakeoverRequest {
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

export interface CoordinatedTakeoverResult {
  readonly attemptId: string;
  readonly relayUrl: string;
  readonly realOrigin: string;
  readonly registrableOrigin: string;
  readonly coalesced: boolean;
  readonly sent: boolean;
  readonly expiresAt: string;
  readonly waitForCompletion: () => Promise<void>;
}

interface ActiveCoalescedTakeover {
  readonly key: string;
  readonly ownerSessionId: string;
  readonly attemptId: string;
  readonly relayUrl: string;
  readonly realOrigin: string;
  readonly registrableOrigin: string;
  readonly api: TakeoverApiAdapter;
  expiresAtMs: number;
  expiresAt: string;
  completed: boolean;
  readonly waiters: Set<() => void>;
}

export class BrokerTakeoverCoordinator {
  private readonly activeByKey = new Map<string, ActiveCoalescedTakeover>();
  private readonly activeBySession = new Map<string, ActiveCoalescedTakeover>();
  private readonly now: () => number;

  constructor(options: { readonly now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  private makeKey(profileId: string, registrableOrigin: string): string {
    return `${profileId}::${registrableOrigin}`;
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [key, entry] of this.activeByKey.entries()) {
      if (entry.completed || entry.expiresAtMs <= nowMs) {
        this.activeByKey.delete(key);
        if (this.activeBySession.get(entry.ownerSessionId) === entry) {
          this.activeBySession.delete(entry.ownerSessionId);
        }
        entry.completed = true;
        for (const wake of entry.waiters) wake();
        entry.waiters.clear();
      }
    }
  }

  async registerOrCoalesce(req: CoordinatedTakeoverRequest): Promise<CoordinatedTakeoverResult> {
    this.pruneExpired();
    const registrableOrigin = deriveRegistrableOrigin(req.realOrigin);
    const key = this.makeKey(req.profileId, registrableOrigin);
    const existing = this.activeByKey.get(key);

    if (existing !== undefined && !existing.completed) {
      return {
        attemptId: existing.attemptId,
        relayUrl: existing.relayUrl,
        realOrigin: existing.realOrigin,
        registrableOrigin: existing.registrableOrigin,
        coalesced: true,
        sent: false,
        expiresAt: existing.expiresAt,
        waitForCompletion: () => this.waitForEntry(existing),
      };
    }

    const res = await req.api.notifyHumanTakeover(
      {
        prompt_kind: "human_takeover",
        service: req.service,
        profile_id: req.profileId,
        session_id: req.sessionId,
        registrable_origin: registrableOrigin,
        real_origin: req.realOrigin,
        upstream_ticket_url: req.upstreamTicketUrl,
        expires_at: req.expiresAt,
        notify_channel: req.notifyChannel,
        ...(req.quotedReason !== undefined && req.quotedReason.length > 0
          ? { quoted_reason: req.quotedReason }
          : {}),
      },
      req.signal,
    );

    const parsedExp = Date.parse(res.expires_at);
    const entry: ActiveCoalescedTakeover = {
      key,
      ownerSessionId: req.sessionId,
      attemptId: res.attempt_id,
      relayUrl: res.relay_url,
      realOrigin: req.realOrigin,
      registrableOrigin,
      api: req.api,
      expiresAt: res.expires_at,
      expiresAtMs: Number.isFinite(parsedExp) ? parsedExp : this.now() + 10 * 60_000,
      completed: false,
      waiters: new Set(),
    };
    this.activeByKey.set(key, entry);
    this.activeBySession.set(req.sessionId, entry);

    return {
      attemptId: entry.attemptId,
      relayUrl: entry.relayUrl,
      realOrigin: entry.realOrigin,
      registrableOrigin: entry.registrableOrigin,
      coalesced: res.deduped === true,
      sent: res.sent,
      expiresAt: entry.expiresAt,
      waitForCompletion: () => this.waitForEntry(entry),
    };
  }

  private waitForEntry(entry: ActiveCoalescedTakeover): Promise<void> {
    if (entry.completed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      entry.waiters.add(resolve);
    });
  }

  async updateUpstreamForSession(
    sessionId: string,
    upstreamTicketUrl: string,
    expiresAt?: string,
  ): Promise<void> {
    const entry = this.activeBySession.get(sessionId);
    if (entry === undefined || entry.completed) return;
    if (expiresAt !== undefined) {
      entry.expiresAt = expiresAt;
      const parsedExp = Date.parse(expiresAt);
      if (Number.isFinite(parsedExp)) entry.expiresAtMs = parsedExp;
    }
    await entry.api
      .updateTakeoverUpstream(entry.attemptId, upstreamTicketUrl, expiresAt)
      .catch(() => undefined);
  }

  async completeForSession(sessionId: string, options: { readonly revoke?: boolean } = {}): Promise<void> {
    const entry = this.activeBySession.get(sessionId);
    if (entry === undefined) return;
    this.activeBySession.delete(sessionId);
    if (this.activeByKey.get(entry.key) === entry) {
      this.activeByKey.delete(entry.key);
    }
    entry.completed = true;
    for (const wake of entry.waiters) wake();
    entry.waiters.clear();
    if (options.revoke !== false) {
      await entry.api.revokeTakeover(entry.attemptId).catch(() => undefined);
    }
  }
}
