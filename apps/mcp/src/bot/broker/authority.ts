import { composeOperatorSignals } from "../request-cancellation.js";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DocumentGeneration, OpaqueContextId, OpaquePageId } from "../driver/types.js";
import { BrokerRefusal } from "./refusal.js";
import type { BrokerAccount } from "./protocol.js";
import {
  CeremonyGate,
  assertHandleBinding,
  type CeremonyLease,
  type CeremonyLeaseRequest,
  type HandleBinding,
} from "./ceremony-gate.js";
import type { CeremonyJournal } from "./ceremony-journal.js";

/** Bounded per-session resource limits enforced across broker + REPL workers. */
export interface SessionResourceLimits {
  readonly maxFrameBytes: number;
  readonly maxReplyFrameBytes: number;
  readonly maxPendingPerSession: number;
  readonly turnCpuTimeoutMs: number;
  readonly turnWallTimeoutMs: number;
  readonly maxOutputBytes: number;
}

export const DEFAULT_SESSION_RESOURCE_LIMITS: SessionResourceLimits = {
  maxFrameBytes: 256 * 1024,
  maxReplyFrameBytes: 8 * 1024 * 1024,
  maxPendingPerSession: 32,
  turnCpuTimeoutMs: 5_000,
  turnWallTimeoutMs: 15_000,
  maxOutputBytes: 64 * 1024,
};

export interface BrokerAuthorityOptions {
  ceremonyGate?: CeremonyGate;
  ceremonyJournal?: CeremonyJournal;
  limits?: Partial<SessionResourceLimits>;
}

/**
 * Who is calling. Deliberately NOT an account: the connection proves only that
 * the caller is the user who owns the socket directory. An account is named by
 * the individual calls that act as one (see BrokerAccount).
 */
export interface BrokerPrincipal {
  agentId: string;
  clientId: string;
}
export interface BrokerSessionPort {
  targetId: string;
  readonly deliverCredentials?: boolean;
  prepare?(name: string, args: Record<string, unknown>): Promise<unknown> | unknown;
  invoke(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    requestId: string,
    prepared?: unknown,
    account?: BrokerAccount,
    caller?: BrokerPrincipal,
    /** See CommandRequest.deliverCredentials. */
    deliverCredentials?: boolean,
  ): Promise<unknown>;
  /** True only after owned tabs and pending outcome custody are resolved. */
  close(reason?: "finish" | "disconnect" | "expiry"): Promise<boolean>;
  orphan(): Promise<void>;
}

/** How long a dropped connection's sessions survive before they are closed. */
export const CONNECTION_SESSION_GRACE_MS = 5_000;

interface Admission {
  clientId: string;
  abort: AbortController;
}
interface Actor {
  principal: BrokerPrincipal;
  sessionId: string;
  port: BrokerSessionPort;
  abort: AbortController;
  tail: Promise<void>;
  pending: number;
  closePromise?: Promise<boolean>;
}

const READ_ONLY_OPERATOR_COMMANDS = new Set([
  "operate_observe",
  "operate_screenshot",
  "operate_network",
  "operate_fetch_text",
  "operate_share",
  "operate_download",
]);

interface InFlightCommand {
  principal: BrokerPrincipal;
  sessionId: string;
  abort: AbortController;
  isMutation: boolean;
  settled: Promise<void>;
}

/** This object lives only in the broker. No Page, Browser or CDP handle crosses
 * the transport. A principal is established by connection setup, which takes
 * no credential and names no account. A session is named by a plain session id
 * and owned by the connection that opened it: there are no capabilities,
 * leases, or detached states. */
interface HandedOffSession {
  readonly agentId: string;
  readonly accountId: string | null;
  readonly resumeToken: string;
}

export class BrokerAuthority {
  private readonly actors = new Map<string, Actor>();
  private readonly admissions = new Map<string, Admission>();
  private readonly pendingGraceCloses = new Set<string>();
  private readonly handedOff = new Map<string, HandedOffSession>();
  private readonly sessionBindings = new Map<string, Map<OpaquePageId, HandleBinding>>();
  private readonly inFlightCommands = new Set<InFlightCommand>();
  readonly ceremonyGate: CeremonyGate;
  readonly ceremonyJournal?: CeremonyJournal;
  readonly limits: SessionResourceLimits;

  constructor(options?: BrokerAuthorityOptions) {
    this.ceremonyGate = options?.ceremonyGate ?? new CeremonyGate();
    if (options?.ceremonyJournal !== undefined) {
      this.ceremonyJournal = options.ceremonyJournal;
    }
    this.limits = {
      ...DEFAULT_SESSION_RESOURCE_LIMITS,
      ...(options?.limits ?? {}),
    };
  }

  /** Register or update an opaque `(principal, contextId, pageId, docGen)` binding for a session. */
  bindSessionHandle(
    principal: BrokerPrincipal,
    sessionId: string,
    handle: {
      contextId: OpaqueContextId;
      pageId: OpaquePageId;
      docGen: DocumentGeneration;
      topOrigin?: string;
    },
  ): HandleBinding {
    const actor = this.resolve(principal, sessionId);
    const binding: HandleBinding = {
      principal: { ...actor.principal },
      contextId: handle.contextId,
      pageId: handle.pageId,
      docGen: handle.docGen,
      ...(handle.topOrigin !== undefined ? { topOrigin: handle.topOrigin } : {}),
    };
    let pages = this.sessionBindings.get(sessionId);
    if (pages === undefined) {
      pages = new Map();
      this.sessionBindings.set(sessionId, pages);
    }
    pages.set(handle.pageId, binding);
    return binding;
  }

  /** Update the live `docGen` / `topOrigin` when a bound page navigates. */
  updateHandleGeneration(
    sessionId: string,
    pageId: OpaquePageId,
    docGen: DocumentGeneration,
    topOrigin?: string,
  ): HandleBinding | undefined {
    const pages = this.sessionBindings.get(sessionId);
    const current = pages?.get(pageId);
    if (current === undefined) return undefined;
    const next: HandleBinding = {
      ...current,
      docGen,
      ...(topOrigin !== undefined
        ? { topOrigin }
        : current.topOrigin !== undefined
          ? { topOrigin: current.topOrigin }
          : {}),
    };
    pages!.set(pageId, next);
    return next;
  }

  /**
   * Revalidate `(principal, contextId, pageId, docGen[, topOrigin])` at
   * dispatch and delivery boundaries. Throws `BrokerRefusal` on any mismatch.
   */
  revalidateHandle(
    principal: BrokerPrincipal,
    sessionId: string,
    expected: {
      contextId: OpaqueContextId;
      pageId: OpaquePageId;
      docGen: DocumentGeneration;
      topOrigin?: string;
    },
  ): HandleBinding {
    this.resolve(principal, sessionId);
    const live = this.sessionBindings.get(sessionId)?.get(expected.pageId);
    if (live === undefined) {
      throw new BrokerRefusal(
        "stale_lease",
        "Opaque page handle is not registered on this session",
      );
    }
    assertHandleBinding(
      {
        principal,
        contextId: expected.contextId,
        pageId: expected.pageId,
        docGen: expected.docGen,
        ...(expected.topOrigin !== undefined ? { topOrigin: expected.topOrigin } : {}),
      },
      live,
    );
    return live;
  }

  /**
   * Keep an already-dispatched browser mutation (such as an interrupted payment
   * submit whose caller disconnected while the browser operation is still
   * running) fenced as an active mutation until it settles.
   * Subsequent ceremonies drain this promise before starting secret work (or
   * fail closed on drain timeout), and serialized session mutations queue behind it.
   */
  trackDetachedMutation(
    principal: BrokerPrincipal,
    sessionId: string,
    operation: Promise<unknown>,
  ): void {
    let resolveSettled!: () => void;
    const settled = new Promise<void>((r) => {
      resolveSettled = r;
    });
    const entry: InFlightCommand = {
      principal: { ...principal },
      sessionId,
      abort: new AbortController(),
      isMutation: true,
      settled,
    };
    this.inFlightCommands.add(entry);

    const actor = this.actors.get(sessionId);
    const done = operation.then(
      () => undefined,
      () => undefined,
    );
    if (actor !== undefined) {
      actor.pending += 1;
      actor.tail = actor.tail
        .then(() => done)
        .finally(() => {
          this.inFlightCommands.delete(entry);
          actor.pending = Math.max(0, actor.pending - 1);
          resolveSettled();
        });
    } else {
      void done.finally(() => {
        this.inFlightCommands.delete(entry);
        resolveSettled();
      });
    }
  }

  /** Verify that `principal` currently owns `sessionId`, throwing `stale_lease` otherwise. */
  assertOwnedSession(principal: BrokerPrincipal, sessionId: string): void {
    this.resolve(principal, sessionId);
  }

  /** Whether `sessionId` is currently detached in a broker-authorized handoff state. */
  isHandedOff(sessionId: string): boolean {
    return this.handedOff.has(sessionId);
  }

  /**
   * Explicitly detach an owned live session so a subsequent authorized invocation
   * (e.g., a second CLI process) can resume it without losing the browser page.
   */
  handoff(principal: BrokerPrincipal, sessionId: string, accountId: string | null): string {
    const actor = this.resolve(principal, sessionId);
    if (actor.closePromise !== undefined) {
      throw new BrokerRefusal("stale_lease", "Closing session cannot be handed off");
    }
    if (actor.pending > 0) {
      throw new BrokerRefusal(
        "session_busy",
        "Cannot hand off a session while commands are still in flight",
      );
    }
    const resumeToken = randomBytes(24).toString("base64url");
    this.handedOff.set(sessionId, {
      agentId: principal.agentId,
      accountId,
      resumeToken,
    });
    return resumeToken;
  }

  /**
   * Transfer ownership of a previously handed-off session to `newPrincipal` after
   * verifying agent, account, and the single-use handoff resume token.
   */
  resume(
    newPrincipal: BrokerPrincipal,
    sessionId: string,
    options: { accountId: string | null; resumeToken?: string },
  ): void {
    const actor = this.actors.get(sessionId);
    const grant = this.handedOff.get(sessionId);
    if (actor === undefined || actor.closePromise !== undefined || grant === undefined) {
      throw new BrokerRefusal("stale_lease", "Session is not available for resume");
    }
    if (grant.agentId !== newPrincipal.agentId || grant.accountId !== options.accountId) {
      throw new BrokerRefusal(
        "unauthorized_principal",
        "Caller is not authorized to resume this session",
      );
    }
    if (typeof options.resumeToken !== "string" || options.resumeToken.length === 0) {
      throw new BrokerRefusal(
        "unauthorized_principal",
        "A valid single-use session resume token is required to resume this session",
      );
    }
    const a = Buffer.from(options.resumeToken, "utf8");
    const b = Buffer.from(grant.resumeToken, "utf8");
    if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) {
      throw new BrokerRefusal("unauthorized_principal", "Invalid session resume token");
    }
    // Single-use: consume the handoff grant immediately upon authorization.
    this.handedOff.delete(sessionId);
    actor.principal = { ...newPrincipal };
    const bindings = this.sessionBindings.get(sessionId);
    if (bindings !== undefined) {
      for (const [pageId, binding] of bindings) {
        bindings.set(pageId, { ...binding, principal: { ...newPrincipal } });
      }
    }
  }

  /** Run a login/payment/OTP ceremony under an exclusive broker-wide lease.
   * Immediately fences and aborts ALL queued or in-flight non-ceremony commands
   * (including commands from the same client), then drains any already-dispatched
   * browser mutations to settlement before starting secret work. */
  async runExclusiveCeremony<T>(
    request: CeremonyLeaseRequest,
    work: (lease: CeremonyLease) => Promise<T>,
    options?: { mutationDrainTimeoutMs?: number },
  ): Promise<T> {
    this.resolve(request.principal, request.sessionId);
    const drainTimeoutMs = options?.mutationDrainTimeoutMs ?? 5_000;
    return await this.ceremonyGate.runExclusive(request, async (lease) => {
      const snapshot = [...this.inFlightCommands];
      for (const entry of snapshot) {
        if (!entry.abort.signal.aborted) {
          entry.abort.abort(
            new BrokerRefusal(
              "ceremony_active",
              `Command fenced by exclusive ${lease.kind} ceremony`,
            ),
          );
        }
      }
      const mutationDrains = snapshot
        .filter((entry) => entry.isMutation)
        .map((entry) => entry.settled);
      if (mutationDrains.length > 0) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            Promise.all(mutationDrains),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                reject(
                  new BrokerRefusal(
                    "ceremony_drain_timeout",
                    `Dispatched browser mutation did not settle within ${drainTimeoutMs}ms before ${lease.kind} ceremony`,
                  ),
                );
              }, drainTimeoutMs);
            }),
          ]);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
      return await work(lease);
    });
  }

  /**
   * Execute a non-ceremony broker RPC under the shared command fence and
   * per-session mutation queue. Rechecks ceremony epoch at dispatch AND
   * delivery so any read/mutation overlapping a ceremony fails closed.
   */
  executeFencedRpc<T>(
    principal: BrokerPrincipal,
    sessionId: string,
    work: (signal: AbortSignal) => Promise<T>,
    options?: { serialize?: boolean; signal?: AbortSignal },
  ): Promise<T> {
    this.ceremonyGate.assertNoActiveCeremony("Broker RPC", { dispatched: false });
    const actor = this.resolve(principal, sessionId);
    if (actor.closePromise !== undefined || actor.abort.signal.aborted) {
      throw new BrokerRefusal("stale_lease", "Session is closing or expired");
    }
    if (actor.pending >= this.limits.maxPendingPerSession) {
      throw new BrokerRefusal(
        "resource_limit_exceeded",
        `Pending call limit exceeded (${this.limits.maxPendingPerSession})`,
      );
    }
    const epochBefore = this.ceremonyGate.ceremonyEpoch;
    const ceremonyFence = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((r) => {
      resolveSettled = r;
    });
    const isMutation = options?.serialize !== false;
    const flightEntry: InFlightCommand = {
      principal: { ...principal },
      sessionId,
      abort: ceremonyFence,
      isMutation,
      settled,
    };
    this.inFlightCommands.add(flightEntry);
    const composed = composeOperatorSignals([
      actor.abort.signal,
      ceremonyFence.signal,
      ...(options?.signal ? [options.signal] : []),
    ]);
    const signal = composed.signal;
    const run = async (): Promise<T> => {
      this.ceremonyGate.assertCeremonyEpochUnchanged(epochBefore, "Broker RPC", {
        dispatched: false,
      });
      if (signal.aborted) {
        const reason = signal.reason;
        if (reason instanceof BrokerRefusal) {
          throw new BrokerRefusal(reason.code, reason.message, { dispatched: false });
        }
        throw new BrokerRefusal("cancelled", "RPC fenced before dispatch", { dispatched: false });
      }
      const result = await work(signal);
      this.ceremonyGate.assertCeremonyEpochUnchanged(epochBefore, "Broker RPC delivery", {
        dispatched: true,
      });
      if (ceremonyFence.signal.aborted) {
        const reason = ceremonyFence.signal.reason;
        if (reason instanceof BrokerRefusal) {
          throw new BrokerRefusal(reason.code, reason.message, { dispatched: true });
        }
        throw new BrokerRefusal("ceremony_active", "RPC delivery fenced by ceremony", {
          dispatched: true,
        });
      }
      return result;
    };

    if (!isMutation) {
      return run().finally(() => {
        this.inFlightCommands.delete(flightEntry);
        composed.dispose();
        resolveSettled();
      });
    }

    const previousTail = actor.tail;
    actor.pending += 1;
    const resultPromise = previousTail.then(() => run());
    actor.tail = resultPromise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.inFlightCommands.delete(flightEntry);
        actor.pending -= 1;
        composed.dispose();
        resolveSettled();
      });
    return resultPromise;
  }

  private resolve(principal: BrokerPrincipal, sessionId: string): Actor {
    const actor = this.actors.get(sessionId);
    if (actor === undefined || actor.principal.clientId !== principal.clientId)
      throw new BrokerRefusal("stale_lease", "Session does not name an owned live session");
    return actor;
  }

  /** Start a session on the shared browser. In-flight admissions are tracked so
   * a dropped connection aborts its own starting session instead of adopting
   * one nobody is waiting for. */
  async open(
    principal: BrokerPrincipal,
    create: (sessionId: string, signal: AbortSignal) => Promise<BrokerSessionPort>,
    cleanupFailedAdmission?: (sessionId: string) => Promise<boolean>,
    orphanFailedAdmission?: (sessionId: string) => Promise<void>,
    requestSignal?: AbortSignal,
  ): Promise<string> {
    const id = randomUUID();
    const abort = new AbortController();
    const composed = composeOperatorSignals([
      abort.signal,
      ...(requestSignal ? [requestSignal] : []),
    ]);
    const signal = composed.signal;
    this.admissions.set(id, { clientId: principal.clientId, abort });
    let port: BrokerSessionPort | undefined;
    try {
      port = await create(id, signal);
      const actor: Actor = {
        principal: { ...principal },
        sessionId: id,
        port,
        abort,
        tail: Promise.resolve(),
        pending: 0,
      };
      this.actors.set(id, actor);
      if (signal.aborted) {
        await this.closeActor(actor);
        throw new BrokerRefusal("cancelled", "Client disconnected during admission");
      }
      return id;
    } catch (error) {
      if (port === undefined) {
        const closed = (await cleanupFailedAdmission?.(id)) ?? false;
        if (!closed) await orphanFailedAdmission?.(id);
      }
      throw error;
    } finally {
      composed.dispose();
      this.admissions.delete(id);
    }
  }

  busyReadReceipt(
    principal: BrokerPrincipal,
    sessionId: string,
  ): Record<string, unknown> | undefined {
    this.ceremonyGate.assertNoActiveCeremony("Read");
    const actor = this.resolve(principal, sessionId);
    if (actor.pending === 0) return undefined;
    return {
      session_id: sessionId,
      status: "session_busy",
      execution: "pending",
      mutation: "unknown",
      cleanup: "open",
      closed: false,
    };
  }

  invoke(
    principal: BrokerPrincipal,
    sessionId: string,
    requestId: string,
    name: string,
    args: Record<string, unknown>,
    requestSignal?: AbortSignal,
    account?: BrokerAccount,
    deliverCredentials = false,
  ): Promise<unknown> {
    this.ceremonyGate.assertNoActiveCeremony(`Command ${name}`);
    const actor = this.resolve(principal, sessionId);
    if (actor.closePromise !== undefined || actor.abort.signal.aborted) {
      throw new BrokerRefusal("stale_lease", "Session is closing or expired");
    }
    if (actor.pending >= this.limits.maxPendingPerSession) {
      throw new BrokerRefusal(
        "resource_limit_exceeded",
        `Pending call limit exceeded (${this.limits.maxPendingPerSession})`,
      );
    }
    if (deliverCredentials && actor.port.deliverCredentials !== true)
      throw new BrokerRefusal(
        "invalid_arguments",
        "Credential delivery was not enabled at session open",
      );
    if (actor.port.deliverCredentials && name === "operate_login" && args.action === "load_saved")
      throw new BrokerRefusal("invalid_arguments", "Hosted browser fill requires a hosted session");
    if (["operate_observe", "operate_screenshot"].includes(name) && actor.pending > 0)
      return Promise.resolve({
        session_id: sessionId,
        status: "session_busy",
        execution: "pending",
        mutation: "unknown",
        cleanup: "open",
        closed: false,
      });
    const epochBefore = this.ceremonyGate.ceremonyEpoch;
    const invocationLease = actor.abort;
    const ceremonyFence = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((r) => {
      resolveSettled = r;
    });
    const flightEntry: InFlightCommand = {
      principal: { ...principal },
      sessionId,
      abort: ceremonyFence,
      isMutation: !READ_ONLY_OPERATOR_COMMANDS.has(name),
      settled,
    };
    this.inFlightCommands.add(flightEntry);
    const composed = composeOperatorSignals([
      invocationLease.signal,
      ceremonyFence.signal,
      ...(requestSignal ? [requestSignal] : []),
    ]);
    const signal = composed.signal;
    const previousTail = actor.tail;
    const preparation =
      actor.port.prepare === undefined
        ? undefined
        : Promise.resolve().then(() => {
            this.ceremonyGate.assertCeremonyEpochUnchanged(epochBefore, `Prepare ${name}`);
            if (signal.aborted)
              throw signal.reason ?? new BrokerRefusal("cancelled", "Preparation cancelled");
            return actor.port.prepare!(name, args);
          });
    actor.pending += 1;
    const invokePrepared = async (prepared: unknown): Promise<unknown> => {
      // Fence queued commands right at dispatch before touching the browser port.
      this.ceremonyGate.assertCeremonyEpochUnchanged(epochBefore, `Command ${name}`);
      if (signal.aborted) {
        throw signal.reason ?? new BrokerRefusal("cancelled", "Command fenced before dispatch");
      }
      const value = await actor.port.invoke(
        name,
        args,
        signal,
        requestId,
        prepared,
        account,
        principal,
        actor.port.deliverCredentials === true,
      );
      // Fence delivery against ANY ceremony that started or completed while this command ran.
      this.ceremonyGate.assertCeremonyEpochUnchanged(epochBefore, `Delivery of ${name}`);
      if (ceremonyFence.signal.aborted) {
        throw (
          ceremonyFence.signal.reason ??
          new BrokerRefusal("ceremony_active", "Delivery fenced by ceremony")
        );
      }
      return value;
    };
    const result =
      preparation === undefined
        ? previousTail.then(() => invokePrepared(undefined))
        : preparation.then(
            (prepared) => previousTail.then(() => invokePrepared(prepared)),
            (error: unknown) =>
              previousTail.then(() => {
                throw error;
              }),
          );
    actor.tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.inFlightCommands.delete(flightEntry);
        actor.pending -= 1;
        composed.dispose();
        resolveSettled();
      });
    return result;
  }

  /** Terminal intent fences immediately; lifecycle owns draining and cleanup.
   * It must never sit behind the mutation tail it is trying to cancel. */
  async finish(
    principal: BrokerPrincipal,
    sessionId: string,
    requestId: string,
    args: Record<string, unknown>,
    account?: BrokerAccount,
  ): Promise<unknown> {
    const actor = this.resolve(principal, sessionId);
    actor.abort.abort(new BrokerRefusal("cancelled", "Session finishing"));
    return await actor.port.invoke(
      "operate_finish",
      args,
      new AbortController().signal,
      requestId,
      undefined,
      account,
      principal,
    );
  }

  /** Terminal cleanup already removed the session; drop its broker bookkeeping. */
  retire(principal: BrokerPrincipal, sessionId: string): void {
    const actor = this.actors.get(sessionId);
    if (actor !== undefined && actor.principal.clientId === principal.clientId) {
      this.actors.delete(sessionId);
      this.handedOff.delete(sessionId);
      this.sessionBindings.delete(sessionId);
    }
  }

  async close(
    principal: BrokerPrincipal,
    sessionId: string,
    terminalProven = false,
  ): Promise<boolean> {
    if (terminalProven && !this.actors.has(sessionId)) return true;
    return await this.closeActor(this.resolve(principal, sessionId), "finish");
  }

  /** Tear down an expired session (e.g., idle-reaped ephemeral session),
   * aborting in-flight work and releasing its actor slot and opaque bindings. */
  async expireSession(sessionId: string): Promise<boolean> {
    const actor = this.actors.get(sessionId);
    if (actor === undefined) {
      this.handedOff.delete(sessionId);
      this.sessionBindings.delete(sessionId);
      return true;
    }
    if (actor.closePromise !== undefined) return await actor.closePromise;
    actor.abort.abort(
      new BrokerRefusal("stale_lease", "Ephemeral session expired due to idle timeout"),
    );
    actor.closePromise = (async () => {
      await actor.tail.catch(() => undefined);
      const proven = await actor.port.close("expiry").catch(() => false);
      if (proven) {
        this.actors.delete(actor.sessionId);
        this.handedOff.delete(actor.sessionId);
        this.sessionBindings.delete(actor.sessionId);
      }
      return proven;
    })();
    return await actor.closePromise;
  }

  private closeActor(
    actor: Actor,
    reason: "finish" | "disconnect" = "disconnect",
  ): Promise<boolean> {
    if (actor.closePromise !== undefined) return actor.closePromise;
    actor.abort.abort();
    actor.closePromise = (async () => {
      await actor.tail.catch(() => undefined);
      const proven = await actor.port.close(reason).catch(() => false);
      if (proven) {
        this.actors.delete(actor.sessionId);
        this.handedOff.delete(actor.sessionId);
        this.sessionBindings.delete(actor.sessionId);
      }
      return proven;
    })();
    return actor.closePromise;
  }

  private async closeOwnedSessions(clientId: string, reason: "finish" | "disconnect") {
    await Promise.all(
      [...this.actors.values()]
        .filter(
          (actor) =>
            actor.principal.clientId === clientId && !this.handedOff.has(actor.sessionId),
        )
        .map(async (actor) => await this.closeActor(actor, reason)),
    );
  }

  async disconnect(principal: BrokerPrincipal, explicit = false): Promise<void> {
    this.ceremonyJournal?.markPrincipalInFlightUnknown(
      principal.clientId,
      explicit ? "client_disconnected_explicitly" : "client_disconnected_post_submit",
    );
    for (const admission of this.admissions.values())
      if (admission.clientId === principal.clientId) admission.abort.abort();
    if (explicit || this.actors.size === 0) {
      await this.closeOwnedSessions(principal.clientId, "disconnect");
      return;
    }
    // A dropped socket gets a short grace so a tab family is not torn down for
    // a momentary blip. The reconnecting client starts fresh either way.
    const clientId = principal.clientId;
    this.pendingGraceCloses.add(clientId);
    const timer = setTimeout(() => {
      void this.closeOwnedSessions(clientId, "disconnect").finally(() =>
        this.pendingGraceCloses.delete(clientId),
      );
    }, CONNECTION_SESSION_GRACE_MS);
    timer.unref();
  }

  /** Signal shutdown fences every session, including clients whose sockets
   * remain connected. Expiry teardown closes tabs without waiting for a
   * browser call that may be wedged in navigation. */
  async shutdown(): Promise<void> {
    for (const admission of this.admissions.values())
      admission.abort.abort(new BrokerRefusal("broker_lost", "Broker is shutting down"));
    const actors = [...this.actors.values()];
    for (const actor of actors)
      actor.abort.abort(new BrokerRefusal("broker_lost", "Broker is shutting down"));
    await Promise.all(
      actors.map(async (actor) => {
        const closed = await actor.port.close("expiry").catch(() => false);
        if (closed) {
          this.actors.delete(actor.sessionId);
          this.handedOff.delete(actor.sessionId);
        }
      }),
    );
  }

  inventory(): { sessions: number; admitting: number; closing: number } {
    return {
      sessions: this.actors.size,
      admitting: this.admissions.size,
      closing: this.pendingGraceCloses.size,
    };
  }
}
