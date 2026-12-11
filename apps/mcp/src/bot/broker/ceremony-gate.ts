import { randomUUID } from "node:crypto";
import { CardValueOutputMask, type CardMaskRegistration } from "../card-value-output-mask.js";
import type { DocumentGeneration, OpaqueContextId, OpaquePageId } from "../driver/types.js";
import type { BrokerPrincipal } from "./authority.js";
import { BrokerRefusal } from "./refusal.js";

export type CeremonyLeaseKind = "login" | "payment" | "otp" | "capture";

export type BrokerEventCategory =
  | "network"
  | "screenshot"
  | "console"
  | "stack"
  | "trace"
  | "dom"
  | "lifecycle";

const SUPPRESSED_CEREMONY_CATEGORIES: ReadonlySet<BrokerEventCategory> = new Set([
  "network",
  "screenshot",
  "console",
  "stack",
  "trace",
  "dom",
]);

export const REDACTED_SECRET_MARKER = "[redacted]";

export interface BrokerSessionEvent {
  readonly id?: string;
  readonly sessionId: string;
  readonly category: BrokerEventCategory;
  readonly timestamp: number;
  readonly payload: unknown;
}

export interface CeremonyLeaseRequest {
  readonly principal: BrokerPrincipal;
  readonly sessionId: string;
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen: DocumentGeneration;
  readonly kind: CeremonyLeaseKind;
  readonly approvalId?: string;
}

export interface CeremonyLease extends CeremonyLeaseRequest {
  readonly leaseId: string;
  readonly acquiredAt: number;
}

export interface HandleBinding {
  readonly principal: BrokerPrincipal;
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen: DocumentGeneration;
  readonly topOrigin?: string;
}

export interface FrameBindingExpectation {
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly frameId?: string;
  readonly framePath?: string;
  readonly frameDocGen?: DocumentGeneration;
}

export interface FrameBindingActual {
  readonly topOrigin: string;
  readonly frameOrigin: string;
  readonly frameId?: string;
  readonly framePath: string;
  readonly frameDocGen: DocumentGeneration;
  readonly detached?: boolean;
}

export interface ProducerSilencerHook {
  onSilence(lease: CeremonyLease): void;
  onResume(lease: CeremonyLease): void;
}

interface EventSubscriber {
  readonly id: string;
  readonly clientId: string;
  readonly buffered: boolean;
  readonly maxBuffer: number;
  readonly listener: (event: BrokerSessionEvent) => void;
  queue: BrokerSessionEvent[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Revalidate `(principal, contextId, pageId, docGen[, topOrigin])` at broker
 * dispatch and delivery boundaries.
 */
export function assertHandleBinding(expected: HandleBinding, actual: HandleBinding): void {
  if (
    expected.principal.clientId !== actual.principal.clientId ||
    expected.principal.agentId !== actual.principal.agentId
  ) {
    throw new BrokerRefusal("unauthorized_principal", "Principal does not match handle owner");
  }
  if (expected.contextId !== actual.contextId) {
    throw new BrokerRefusal("binding_mismatch", "Opaque contextId mismatch");
  }
  if (expected.pageId !== actual.pageId) {
    throw new BrokerRefusal("binding_mismatch", "Opaque pageId mismatch");
  }
  if (expected.docGen !== actual.docGen) {
    throw new BrokerRefusal(
      "stale_doc_gen",
      `Document generation mismatch: expected ${String(expected.docGen)}, live ${String(actual.docGen)}`,
    );
  }
  if (expected.topOrigin !== undefined && expected.topOrigin !== actual.topOrigin) {
    throw new BrokerRefusal(
      "binding_mismatch",
      `Top origin mismatch: expected ${expected.topOrigin}, live ${String(actual.topOrigin)}`,
    );
  }
}

/**
 * Revalidate `(topOrigin, recipientFrameOrigin, framePath?, frameDocGen?)`
 * right before any sensitive fill/submit so a mid-fill frame replacement
 * aborts cleanly with zero unauthorized fill.
 */
export function assertFrameTargetBinding(
  expected: FrameBindingExpectation,
  actual: FrameBindingActual | null | undefined,
): void {
  if (actual === null || actual === undefined || actual.detached === true) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      "Target frame detached or replaced before dispatch",
    );
  }
  if (actual.topOrigin !== expected.topOrigin) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Top origin changed mid-ceremony: expected ${expected.topOrigin}, live ${actual.topOrigin}`,
    );
  }
  if (actual.frameOrigin !== expected.recipientFrameOrigin) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Recipient frame origin changed mid-ceremony: expected ${expected.recipientFrameOrigin}, live ${actual.frameOrigin}`,
    );
  }
  if (expected.frameId !== undefined && actual.frameId !== expected.frameId) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Recipient frame identity changed mid-ceremony: expected ${expected.frameId}, live ${String(actual.frameId)}`,
    );
  }
  if (expected.framePath !== undefined && actual.framePath !== expected.framePath) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Recipient frame path changed mid-ceremony: expected ${expected.framePath}, live ${actual.framePath}`,
    );
  }
  if (expected.frameDocGen !== undefined && actual.frameDocGen !== expected.frameDocGen) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Recipient frame docGen changed mid-ceremony: expected ${String(expected.frameDocGen)}, live ${String(actual.frameDocGen)}`,
    );
  }
}

/**
 * Hard-block `frame.evaluate()` whenever `frameOrigin !== topOrigin`.
 */
export function assertSameOriginEvaluate(topOrigin: string, frameOrigin: string): void {
  if (!topOrigin || !frameOrigin || topOrigin !== frameOrigin) {
    throw new BrokerRefusal(
      "cross_origin_frame_evaluate_blocked",
      `Cross-origin frame.evaluate is unconditionally blocked (top=${topOrigin}, frame=${frameOrigin})`,
    );
  }
}

/**
 * Broker-side exclusive ceremony coordinator, production-side event silencer,
 * and session-persistent output scrubber.
 *
 * Ensures that during any active login/payment/OTP ceremony:
 * - Only one exclusive ceremony lease can run across all clients/subscribers.
 * - Raw network/screenshot/console/stack/trace/DOM events are dropped AT
 *   PRODUCTION before buffering or serialization.
 * - All pre-buffered events across ALL subscribed clients (including clients
 *   that subscribed prior to the ceremony) are flushed/dropped on lease entry
 *   and exit.
 * - Registered card values (via `CardValueOutputMask`) and secret markers
 *   remain scrubbed for the lifetime of the session.
 */
export class CeremonyGate {
  private lease: CeremonyLease | null = null;
  private epoch = 0;
  private readonly subscribers = new Map<string, EventSubscriber>();
  private readonly silencers = new Set<ProducerSilencerHook>();
  private readonly cardMask = new CardValueOutputMask();
  private readonly cardMaskListeners = new Set<(card: CardMaskRegistration) => void>();
  private readonly secretLiterals = new Set<string>();
  private suppressedEventCount = 0;
  private flushedBufferedEventCount = 0;

  activeLease(): CeremonyLease | null {
    return this.lease;
  }

  /** Monotonic counter incremented on every ceremony lease acquisition and release. */
  get ceremonyEpoch(): number {
    return this.epoch;
  }

  isCeremonyActive(): boolean {
    return this.lease !== null;
  }

  /** Fail closed whenever ANY exclusive ceremony lease is active (no holder exemption). */
  assertNoActiveCeremony(context = "Operation", options?: { readonly dispatched?: boolean }): void {
    if (this.lease !== null) {
      throw new BrokerRefusal(
        "ceremony_active",
        `${context} is blocked by an exclusive ${this.lease.kind} ceremony`,
        options,
      );
    }
  }

  /** Fail closed if a ceremony began or ran since `epochBefore`. */
  assertCeremonyEpochUnchanged(
    epochBefore: number,
    context = "Operation",
    options?: { readonly dispatched?: boolean },
  ): void {
    if (this.lease !== null || this.epoch !== epochBefore) {
      throw new BrokerRefusal(
        "ceremony_active",
        `${context} overlapped an exclusive ceremony (epoch ${String(epochBefore)} -> ${String(this.epoch)})`,
        options,
      );
    }
  }

  shouldEmit(category: BrokerEventCategory): boolean {
    if (this.lease !== null && SUPPRESSED_CEREMONY_CATEGORIES.has(category)) {
      return false;
    }
    return true;
  }

  stats(): {
    active: boolean;
    subscribers: number;
    suppressedEvents: number;
    flushedBufferedEvents: number;
  } {
    return {
      active: this.lease !== null,
      subscribers: this.subscribers.size,
      suppressedEvents: this.suppressedEventCount,
      flushedBufferedEvents: this.flushedBufferedEventCount,
    };
  }

  registerCardMask(card: CardMaskRegistration): void {
    this.cardMask.register(card);
    for (const listener of this.cardMaskListeners) {
      try {
        listener(card);
      } catch {
        // Listener errors must never disable broker-side masking.
      }
    }
  }

  onCardMaskRegistered(listener: (card: CardMaskRegistration) => void): () => void {
    this.cardMaskListeners.add(listener);
    return () => {
      this.cardMaskListeners.delete(listener);
    };
  }

  /** Register a raw secret marker (password, OTP, token, synthetic marker) for session-wide scrubbing. */
  registerSecretMarker(secret: string): void {
    if (typeof secret === "string" && secret.length >= 3) {
      this.secretLiterals.add(secret);
    }
  }

  registerProducerSilencer(hook: ProducerSilencerHook): () => void {
    this.silencers.add(hook);
    return () => {
      this.silencers.delete(hook);
    };
  }

  /**
   * Subscribe a client (e.g. REPL Client A or pre-subscribed watcher Client B)
   * to broker session events.
   */
  subscribe(
    clientId: string,
    listener: (event: BrokerSessionEvent) => void,
    options?: { buffered?: boolean; maxBuffer?: number },
  ): { subscriberId: string; unsubscribe: () => void } {
    const id = `sub_${randomUUID()}`;
    const subscriber: EventSubscriber = {
      id,
      clientId,
      buffered: options?.buffered === true,
      maxBuffer: options?.maxBuffer ?? 256,
      listener,
      queue: [],
    };
    this.subscribers.set(id, subscriber);
    return {
      subscriberId: id,
      unsubscribe: () => {
        subscriber.queue = [];
        this.subscribers.delete(id);
      },
    };
  }

  /**
   * Drop every pre-buffered event queued across ALL subscribers.
   * Called on ceremony entry and right before ceremony exit.
   */
  flushAllClientBuffers(): number {
    let dropped = 0;
    for (const subscriber of this.subscribers.values()) {
      dropped += subscriber.queue.length;
      subscriber.queue = [];
    }
    this.flushedBufferedEventCount += dropped;
    return dropped;
  }

  /**
   * Acquire the broker-wide exclusive ceremony lease. Silences raw event
   * producers immediately and drops all pre-buffered events across all clients.
   */
  acquireLease(request: CeremonyLeaseRequest): CeremonyLease {
    if (this.lease !== null) {
      throw new BrokerRefusal(
        "ceremony_active",
        `Exclusive ceremony lease already held by ${this.lease.principal.clientId} (${this.lease.kind})`,
        { dispatched: false },
      );
    }
    const lease: CeremonyLease = {
      ...request,
      principal: { ...request.principal },
      leaseId: `lease_${randomUUID()}`,
      acquiredAt: Date.now(),
    };
    this.lease = lease;
    this.epoch += 1;
    this.flushAllClientBuffers();
    for (const silencer of this.silencers) {
      try {
        silencer.onSilence(lease);
      } catch {
        // Silencer failures must never unblock ceremony suppression.
      }
    }
    return lease;
  }

  releaseLease(leaseId: string): void {
    if (this.lease === null || this.lease.leaseId !== leaseId) return;
    const released = this.lease;
    // Drain any residual buffers before re-enabling event production.
    this.flushAllClientBuffers();
    this.lease = null;
    this.epoch += 1;
    for (const silencer of this.silencers) {
      try {
        silencer.onResume(released);
      } catch {
        // Best-effort resume.
      }
    }
  }

  async runExclusive<T>(
    request: CeremonyLeaseRequest,
    work: (lease: CeremonyLease) => Promise<T>,
  ): Promise<T> {
    const lease = this.acquireLease(request);
    try {
      return await work(lease);
    } finally {
      this.releaseLease(lease.leaseId);
    }
  }

  /**
   * Assert that `principal` is allowed to run a sensitive read/command right now.
   * While an exclusive ceremony lease is held, every other client is blocked.
   */
  assertNoConflictingCeremony(principal: BrokerPrincipal, sessionId?: string): void {
    if (this.lease === null) return;
    const sameHolder =
      this.lease.principal.clientId === principal.clientId &&
      this.lease.principal.agentId === principal.agentId &&
      (sessionId === undefined || this.lease.sessionId === sessionId);
    if (!sameHolder) {
      throw new BrokerRefusal(
        "ceremony_active",
        `Session is locked by an exclusive ${this.lease.kind} ceremony`,
        { dispatched: false },
      );
    }
  }

  /**
   * Production-side event intake. Drops raw events immediately during a ceremony
   * (before serialization or buffering), and scrubs all remaining events with
   * both `CardValueOutputMask` and registered ceremony secret markers.
   */
  publishEvent(event: BrokerSessionEvent): boolean {
    if (!this.shouldEmit(event.category)) {
      this.suppressedEventCount += 1;
      return false;
    }
    const sanitized: BrokerSessionEvent = {
      ...event,
      id: event.id ?? `evt_${randomUUID()}`,
      payload: this.scrubValue(event.payload),
    };
    for (const subscriber of this.subscribers.values()) {
      if (subscriber.buffered) {
        if (subscriber.queue.length >= subscriber.maxBuffer) {
          subscriber.queue.shift();
        }
        subscriber.queue.push(sanitized);
      } else {
        subscriber.listener(sanitized);
      }
    }
    return true;
  }

  /**
   * Deliver queued events for a buffered subscriber when no ceremony is active.
   * During an active ceremony, refuses delivery and flushes raw queued events.
   */
  drainSubscriber(subscriberId: string): number {
    const subscriber = this.subscribers.get(subscriberId);
    if (subscriber === undefined) return 0;
    if (this.lease !== null) {
      const dropped = subscriber.queue.length;
      subscriber.queue = [];
      this.flushedBufferedEventCount += dropped;
      return 0;
    }
    const items = subscriber.queue;
    subscriber.queue = [];
    for (const item of items) {
      subscriber.listener(item);
    }
    return items.length;
  }

  /** Scrub registered card values and ceremony secret markers from any output value. */
  scrubValue<T>(value: T): T {
    const cardMasked = this.cardMask.active ? this.cardMask.maskValue(value) : value;
    if (this.secretLiterals.size === 0) return cardMasked;
    return this.scrubSecretLiterals(cardMasked);
  }

  private scrubSecretLiterals<T>(value: T): T {
    if (typeof value === "string") {
      let out: string = value;
      for (const secret of this.secretLiterals) {
        if (out.includes(secret)) {
          out = out.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED_SECRET_MARKER);
        }
      }
      return out as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.scrubSecretLiterals(item)) as T;
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.scrubSecretLiterals(v);
      }
      return out as T;
    }
    return value;
  }
}
