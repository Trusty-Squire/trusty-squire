// Public versioned SDK subpath (`@trusty-squire/mcp/client`).
//
// Provides a minimal, zero-Playwright session client over Trusty Squire's
// hardened `rpcV1` broker primitives so embedding applications (such as Grunt)
// can run their own planner/autopilot cleanly on Squire v2.
//
// Security invariants:
// - Negotiates `clientSdkV1` capability up front and fails fast against older brokers.
// - Binds `captureDestination` (Squire/1P/BW vault or trusted caller sink) ONLY
//   at session open; immutable thereafter and never overridable from planner args.
// - Never exposes raw captured secrets in receipts, observations, or errors.

import { randomUUID } from "node:crypto";
import { resolveBrokerSocket } from "./bot/broker/discovery.js";
import {
  OperatorForwarder,
  type OperatorRpcTransport,
} from "./bot/broker/forwarder.js";
import {
  supportsBrokerClientSdkV1,
  supportsBrokerMultiSessionV1,
  supportsBrokerRpcV1,
  type BrokerAccount,
  type BrokerCallReceipt,
  type BrokerCapabilities,
  type BrokerRpcMethod,
  type BrokerRpcResponse,
  type NeedsOwnerActionStatus,
  type SessionCaptureDestination,
  type TabLineageEntry,
} from "./bot/broker/protocol.js";
import { BrokerRefusal } from "./bot/broker/refusal.js";
import type { BrokerNotifier } from "./bot/broker/transport.js";
import type {
  FrameTarget,
  ObserveMode,
  ObserveOptions,
  OpaqueContextId,
  OpaqueDriverTarget,
  OpaqueFrameInfo,
  OpaquePageId,
  OpaquePageInfo,
  PageCapture,
  PageHandle,
} from "./bot/driver/types.js";
import { composeOperatorSignals } from "./bot/request-cancellation.js";
import type { CallerCaptureSink, VaultProviderId } from "./bot/vault/types.js";
import type { SessionGuard } from "./session-guard.js";

export const CLIENT_SDK_VERSION = 1 as const;

export {
  BrokerRefusal,
  supportsBrokerClientSdkV1,
  supportsBrokerMultiSessionV1,
  supportsBrokerRpcV1,
};

export type {
  BrokerAccount,
  BrokerCallReceipt,
  BrokerCapabilities,
  BrokerNotifier,
  BrokerRpcMethod,
  BrokerRpcResponse,
  CallerCaptureSink,
  FrameTarget,
  NeedsOwnerActionStatus,
  ObserveMode,
  ObserveOptions,
  OpaqueContextId,
  OpaqueDriverTarget,
  OpaqueFrameInfo,
  OpaquePageId,
  OpaquePageInfo,
  OperatorRpcTransport,
  PageCapture,
  PageHandle,
  SessionCaptureDestination,
  TabLineageEntry,
  VaultProviderId,
};

/** Capture destination bound exclusively at `openSession()`. */
export type ClientCaptureDestination =
  | {
      readonly kind: "vault";
      readonly provider: VaultProviderId;
      readonly account?: string;
    }
  | {
      readonly kind: "caller_sink";
      /** Required stable sink identifier so distinct caller sinks never share a durable namespace. */
      readonly sinkId: string;
      /**
       * Trusted in-process sink invoked directly for captured credentials.
       * Required when using `caller_sink` over a separate-process broker socket;
       * optional when the broker itself was configured with a matching `callerCaptureSink`.
       */
      readonly sink?: CallerCaptureSink;
    };

export interface OpenClientSessionOptions {
  /** Initial URL to open in the browser session. */
  readonly url: string;
  /** Optional validated durable profile slug (`personal`, `work`, etc.). */
  readonly profile?: string;
  /** Open a disposable isolated ephemeral BrowserContext. */
  readonly ephemeral?: boolean;
  /** Optional idle TTL in milliseconds for disposable ephemeral sessions. */
  readonly ephemeralIdleTtlMs?: number;
  /** Launch background Chrome with non-focus-stealing flags. */
  readonly background?: boolean;
  /** Optional HTTP/HTTPS/SOCKS5 proxy URL. */
  readonly proxy?: string;
  /**
   * Immutable credential capture destination for the entire session lifetime.
   * Defaults to `{ kind: "vault", provider: "squire" }`.
   */
  readonly captureDestination?: ClientCaptureDestination;
  /** When true, arms the pre-reveal restricted observe fence from startup. */
  readonly restrictedObserve?: boolean;
  /** Explicit Unix socket path for the broker (defaults to `resolveBrokerSocket()`). */
  readonly socketPath?: string;
  /** Optional pre-built transport (`OperatorForwarder` or `InProcessOperatorPrincipal`). */
  readonly transport?: OperatorRpcTransport;
  /** Optional account session binding guard (used when creating a default `OperatorForwarder`). */
  readonly guard?: Pick<SessionGuard, "bind">;
  /** Optional explicit Trusty Squire account credentials for default `OperatorForwarder`. */
  readonly account?: BrokerAccount;
  /** Optional session-level cancellation signal. */
  readonly signal?: AbortSignal;
  /** Optional broker user notification callback. */
  readonly onNotification?: BrokerNotifier;
}

export interface ClientRpcCallOptions {
  readonly signal?: AbortSignal;
  readonly requestId?: string;
}

export interface ClientRpcReply<TResult = unknown> {
  readonly rpcVersion: 1;
  readonly ok: boolean;
  readonly result?: TResult;
  readonly error?: { readonly code: string; readonly message: string };
  readonly receipt: BrokerCallReceipt;
}

export interface PageScopeParams {
  readonly contextId?: string;
  readonly pageId?: string;
  readonly docGen?: number;
}

export type PreRevealFenceOption =
  | boolean
  | { readonly operationId?: string; readonly targetRef?: string };

export interface ObserveParams extends PageScopeParams {
  readonly settlePage?: boolean;
  readonly mode?: ObserveMode;
  readonly restricted?: boolean;
  readonly preRevealFence?: PreRevealFenceOption;
  readonly maxFieldBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxElements?: number;
}

export interface ClickParams extends PageScopeParams {
  readonly method?: "click" | "js_click";
  readonly preRevealFence?: PreRevealFenceOption;
}

export type ClientDriverTarget =
  | OpaqueDriverTarget
  | { readonly kind: "ref"; readonly ref: string; readonly frame?: FrameTarget };

export interface CaptureFromPageParams {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly expectedOrigin: string;
  readonly recipientFrameOrigin?: string;
  readonly frameId?: string;
  readonly framePath?: string;
  readonly frameDocGen?: number;
  readonly target?: ClientDriverTarget;
  readonly elementRef?: string;
  readonly strategy?: "element" | "copy_click";
  readonly name: string;
  readonly kind?: "api_key" | "login" | "note";
  readonly fieldName?: string;
  readonly operationId: string;
}

export interface CaptureFromPageResult {
  readonly captured: true;
  readonly stored: true;
  readonly created: boolean;
  readonly reconciled: boolean;
  readonly operationId: string;
  readonly entryId: string;
  readonly destination: string;
  readonly fieldNames: readonly string[];
  readonly origin: string;
}

export interface VaultOtpParams {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly sourceId?: string;
  readonly provider?: VaultProviderId;
  readonly account?: string;
  readonly topOrigin: string;
  readonly recipientFrameOrigin?: string;
  readonly frameId?: string;
  readonly framePath?: string;
  readonly frameDocGen?: number;
  readonly target?: ClientDriverTarget;
  readonly targets?: readonly ClientDriverTarget[];
  readonly submitTarget?: ClientDriverTarget;
}

export type VaultOtpResult =
  | {
      readonly injected: true;
      readonly status?: "injected";
      readonly length: number;
      readonly targetsFilled?: number;
      readonly submitted: boolean;
    }
  | {
      readonly injected: false;
      readonly status: "unavailable" | "expired" | "ambiguous";
      readonly code: "otp_unavailable" | "otp_expired" | "otp_ambiguous";
      readonly reason: string;
      readonly candidateCount?: number;
      readonly receiptId: string;
    };

export interface VaultLoginParams {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly credentialId: string;
  readonly provider?: VaultProviderId;
  readonly account?: string;
  readonly topOrigin: string;
  readonly recipientFrameOrigin?: string;
  readonly frameId?: string;
  readonly framePath?: string;
  readonly frameDocGen?: number;
  readonly approvalId?: string;
  readonly submitIntentId?: string;
  readonly fields: {
    readonly usernameTarget?: ClientDriverTarget;
    readonly passwordTarget: ClientDriverTarget;
    readonly submitTarget?: ClientDriverTarget;
  };
}

export interface SquireClientSession {
  readonly sdkVersion: typeof CLIENT_SDK_VERSION;
  readonly sessionId: string;
  readonly capabilities: Readonly<BrokerCapabilities>;
  readonly captureDestination: Readonly<SessionCaptureDestination>;
  readonly initialObservation: Record<string, unknown>;
  readonly isClosed: boolean;

  /** Dispatch any versioned `rpcV1` broker method with typed receipts and `AbortSignal` support. */
  rpc<TResult = unknown>(
    method: BrokerRpcMethod,
    params?: Record<string, unknown>,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<TResult>>;

  pages(options?: ClientRpcCallOptions): Promise<ClientRpcReply<Array<Record<string, unknown>>>>;
  currentPage(options?: ClientRpcCallOptions): Promise<ClientRpcReply<Record<string, unknown>>>;
  newPage(
    params?: { readonly url?: string },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  closePage(
    pageId: string,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly closed: true; readonly pageId: string }>>;
  navigate(
    url: string,
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  observe(
    params?: ObserveParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<PageCapture>>;
  click(
    target: ClientDriverTarget,
    params?: ClickParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  type(
    target: ClientDriverTarget,
    text: string,
    params?: PageScopeParams & { readonly sealed?: boolean },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly typed: true }>>;
  select(
    target: ClientDriverTarget,
    optionMatcher?: string,
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly selected: string }>>;
  press(
    key: string,
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly pressed: string }>>;
  scroll(
    direction: "up" | "down" | "top" | "bottom",
    params?: PageScopeParams & { readonly target?: ClientDriverTarget },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly scrolled: string }>>;
  screenshot(
    params?: PageScopeParams & { readonly restricted?: boolean },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly image: string }>>;
  frames(
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<OpaqueFrameInfo[]>>;
  share(
    params?: PageScopeParams & { readonly reason?: string; readonly foreground?: boolean },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  stopShare(
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly stopped: true }>>;
  shareStatus(options?: ClientRpcCallOptions): Promise<ClientRpcReply<{ readonly active: boolean }>>;
  dialogs(
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  answerDialog(
    action: "accept" | "dismiss",
    params?: PageScopeParams & { readonly dialogId?: string; readonly promptText?: string },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;

  vaultList(
    filter?: {
      readonly service?: string;
      readonly origin?: string;
      readonly provider?: VaultProviderId;
      readonly account?: string;
    },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Array<Record<string, unknown>>>>;
  vaultLogin(
    params: VaultLoginParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  vaultOtp(
    params: VaultOtpParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<VaultOtpResult>>;
  vaultCaptureFromPage(
    params: CaptureFromPageParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<CaptureFromPageResult>>;
  vaultFetch(
    params: {
      readonly credentialId: string;
      readonly url: string;
      readonly method?: string;
      readonly headers?: Record<string, string>;
      readonly body?: string;
      readonly provider?: VaultProviderId;
      readonly account?: string;
    },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  vaultGrant(
    params: Record<string, unknown>,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  vaultRevoke(
    approvalId: string,
    reason?: string,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly revoked: true; readonly approvalId: string }>>;
  vaultReveal(
    params: {
      readonly ref: string;
      readonly reason: string;
      readonly field?: string;
      readonly approvalId?: string;
      readonly provider?: VaultProviderId;
      readonly account?: string;
    },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  vaultPay(
    params: Record<string, unknown>,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;

  /** Detach the owned session and return a single-use resume token for owner/CLI handoff. */
  handoff(
    options?: ClientRpcCallOptions,
  ): Promise<{ readonly sessionId: string; readonly resumeToken: string; readonly handedOff: true }>;

  /** Close the browser session (and transport if created by `openSession`). */
  close(options?: ClientRpcCallOptions): Promise<void>;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scrubLiterals(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 3 && out.includes(secret)) {
      out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[redacted]");
    }
  }
  return out;
}

function toWireCaptureDestination(
  dest: ClientCaptureDestination | undefined,
): SessionCaptureDestination {
  if (dest === undefined) {
    return Object.freeze({ kind: "vault" as const, provider: "squire" as const });
  }
  if (dest.kind === "vault") {
    return Object.freeze({
      kind: "vault" as const,
      provider: dest.provider,
      ...(dest.account !== undefined ? { account: dest.account } : {}),
    });
  }
  if (typeof dest.sinkId !== "string" || dest.sinkId.trim().length === 0) {
    throw new BrokerRefusal(
      "invalid_arguments",
      "caller_sink capture destination requires a non-empty stable sinkId",
    );
  }
  return Object.freeze({
    kind: "caller_sink" as const,
    sinkId: dest.sinkId.trim(),
  });
}

function defaultGuardForAccount(account?: BrokerAccount): Pick<SessionGuard, "bind"> {
  return {
    bind: async () =>
      account !== undefined
        ? {
            account_id: account.accountId,
            agent_session_token: account.agentSessionToken,
            api_base_url: account.apiBaseUrl,
            registry_base_url: "",
            agent_identity: "sdk-client",
            paired_at: new Date().toISOString(),
            saved_at: new Date().toISOString(),
          }
        : null,
  };
}

/**
 * Open a hardened Squire v2 SDK session over `rpcV1`.
 *
 * Negotiates `clientSdkV1` capability before opening the session and fails fast
 * with `BrokerRefusal("broker_upgrade_required", ...)` if connected to an older broker.
 */
export async function openSession(
  options: OpenClientSessionOptions,
): Promise<SquireClientSession> {
  if (typeof options.url !== "string" || options.url.trim().length === 0) {
    throw new BrokerRefusal("invalid_arguments", "openSession requires a non-empty url");
  }
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new BrokerRefusal("cancelled", "openSession cancelled");
  }

  const ownsTransport = options.transport === undefined;
  const transport: OperatorRpcTransport =
    options.transport ??
    new OperatorForwarder(
      options.socketPath ?? resolveBrokerSocket(),
      options.guard ?? defaultGuardForAccount(options.account),
    );

  const wireDestination = toWireCaptureDestination(options.captureDestination);
  const localCallerSink: CallerCaptureSink | undefined =
    options.captureDestination?.kind === "caller_sink"
      ? options.captureDestination.sink
      : undefined;

  let caps: BrokerCapabilities;
  try {
    caps = await transport.capabilities(options.signal);
    if (caps.rpcV1 !== true || caps.clientSdkV1 !== true) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support clientSdkV1; upgrade and restart the broker before creating keys or payments",
      );
    }
  } catch (err) {
    if (ownsTransport) {
      await transport.close?.().catch(() => undefined);
    }
    throw err;
  }

  let opened: { sessionId?: string; observation: Record<string, unknown> };
  try {
    opened = await transport.openReplSession(
      options.url,
      randomUUID(),
      options.signal,
      options.onNotification,
      {
        ...(options.profile !== undefined ? { profile: options.profile } : {}),
        ...(options.ephemeral === true ? { ephemeral: true } : {}),
        ...(options.ephemeralIdleTtlMs !== undefined
          ? { ephemeralIdleTtlMs: options.ephemeralIdleTtlMs }
          : {}),
        ...(options.background !== undefined ? { background: options.background } : {}),
        ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
        captureDestination: wireDestination,
        ...(options.restrictedObserve === true ? { restrictedObserve: true } : {}),
      },
    );
  } catch (err) {
    if (ownsTransport) {
      await transport.close?.().catch(() => undefined);
    }
    throw err;
  }

  if (typeof opened.sessionId !== "string" || opened.sessionId.length === 0) {
    if (ownsTransport) {
      await transport.close?.().catch(() => undefined);
    }
    throw new BrokerRefusal(
      "session_open_refused",
      "Broker did not mint a live session (owner sign-in or approval may be required)",
    );
  }

  const sessionId = opened.sessionId;
  const frozenCaps = Object.freeze({ ...caps });
  const initialObservation = opened.observation;
  const destinationIdentity =
    wireDestination.kind === "vault"
      ? `vault:${wireDestination.provider}:${wireDestination.account ?? ""}`
      : `caller_sink:${wireDestination.sinkId}`;

  const computeCaptureIntentFingerprint = (p: Record<string, unknown>): string | null => {
    const targetObj =
      p.target !== null && typeof p.target === "object"
        ? (p.target as Record<string, unknown>)
        : null;
    const targetRef =
      typeof p.elementRef === "string"
        ? p.elementRef
        : targetObj?.kind === "ref" && typeof targetObj.ref === "string"
          ? targetObj.ref
          : null;
    if (targetRef === null) return null;
    return JSON.stringify({
      destination: destinationIdentity,
      origin: typeof p.expectedOrigin === "string" ? p.expectedOrigin : "",
      kind: typeof p.kind === "string" ? p.kind : "api_key",
      name: typeof p.name === "string" ? p.name : "",
      fieldName: typeof p.fieldName === "string" ? p.fieldName : "api_key",
      strategy: typeof p.strategy === "string" ? p.strategy : "element",
      targetRef,
      frameId: typeof p.frameId === "string" ? p.frameId : "",
      framePath: typeof p.framePath === "string" ? p.framePath : "",
      recipientFrameOrigin:
        typeof p.recipientFrameOrigin === "string" ? p.recipientFrameOrigin : "",
    });
  };

  const localCommittedOps = new Map<
    string,
    { entryId: string; fieldNames: readonly string[]; origin: string; intentFingerprint: string }
  >();
  // Tracks the exact full capture intent for wire operations initiated by this session.
  const wireOperationIntents = new Map<string, string>();
  // Tracks wire-mode `caller_sink` broker confirmations that failed or were
  // dropped so retries/reconciliation flush confirmation to the broker before
  // reporting success (and disarm the broker fence once confirmed).
  const pendingBrokerConfirmations = new Map<
    string,
    {
      readonly confirmToken: string;
      readonly stored: boolean;
      readonly entryId?: string;
      readonly outcome: "committed" | "ambiguous" | "failed";
      readonly paramsFingerprint?: string;
    }
  >();
  const wireConfirmTokens = new Map<string, string>();

  const confirmWireCaptureWithRetry = async (
    operationId: string,
    confirmToken: string,
    payload: {
      readonly stored: boolean;
      readonly entryId?: string;
      readonly outcome: "committed" | "ambiguous" | "failed";
      readonly paramsFingerprint?: string;
    },
  ): Promise<{ confirmed: boolean; mismatchError?: { code: string; message: string } }> => {
    const delays = [0, 25, 75];
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (delays[attempt]! > 0) {
        await new Promise((r) => setTimeout(r, delays[attempt]!));
      }
      try {
        const ack = await transport.rpc(
          {
            sessionId,
            method: "vault.captureFromPage",
            params: {
              confirmOperationId: operationId,
              confirmToken,
              stored: payload.stored,
              ...(payload.entryId !== undefined ? { entryId: payload.entryId } : {}),
              outcome: payload.outcome,
              ...(payload.paramsFingerprint !== undefined
                ? { paramsFingerprint: payload.paramsFingerprint }
                : {}),
            },
          },
          randomUUID(),
        );
        if (ack.ok) {
          pendingBrokerConfirmations.delete(operationId);
          return { confirmed: true };
        }
        if (ack.error?.code === "operation_parameter_mismatch") {
          return { confirmed: false, mismatchError: ack.error };
        }
      } catch {
        // Retry on transient transport drop; fall through to pending tracking if exhausted.
      }
    }
    pendingBrokerConfirmations.set(operationId, {
      confirmToken,
      stored: payload.stored,
      ...(payload.entryId !== undefined ? { entryId: payload.entryId } : {}),
      outcome: payload.outcome,
      ...(payload.paramsFingerprint !== undefined
        ? { paramsFingerprint: payload.paramsFingerprint }
        : {}),
    });
    return { confirmed: false };
  };
  let closed = false;

  const composeSignal = (callSignal?: AbortSignal) => {
    const signals = [
      ...(options.signal !== undefined ? [options.signal] : []),
      ...(callSignal !== undefined ? [callSignal] : []),
    ];
    return signals.length > 0 ? composeOperatorSignals(signals) : null;
  };

  const rpc = async <TResult = unknown>(
    method: BrokerRpcMethod,
    params: Record<string, unknown> = {},
    callOpts?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<TResult>> => {
    if (closed) {
      throw new BrokerRefusal("stale_lease", "Client session is closed");
    }
    const composed = composeSignal(callOpts?.signal);
    const signal = composed?.signal;
    const requestId = callOpts?.requestId ?? randomUUID();

    try {
      if (signal?.aborted) {
        throw signal.reason ?? new BrokerRefusal("cancelled", "RPC cancelled before dispatch");
      }

      // Wire-mode caller_sink idempotency reconciliation BEFORE re-running captureFromPage
      // (protects against dropped sink ack after commit). Never short-circuit if
      // params include any destination-override fields so the broker refuses them.
      const hasForbiddenCaptureArg =
        method === "vault.captureFromPage" &&
        Object.keys(params).some((k) =>
          [
            "captureDestination",
            "destination",
            "sink",
            "sinkId",
            "sinkPath",
            "deliverCredentials",
            "callback",
            "callbackUrl",
            "outputPath",
            "filePath",
            "targetSink",
            "redirectTo",
            "provider",
            "account",
          ].includes(k),
        );
      const currentIntentFingerprint =
        method === "vault.captureFromPage" ? computeCaptureIntentFingerprint(params) : null;

      if (
        method === "vault.captureFromPage" &&
        !hasForbiddenCaptureArg &&
        localCallerSink !== undefined &&
        currentIntentFingerprint !== null &&
        typeof params.operationId === "string" &&
        params.operationId.length > 0
      ) {
        const opId = params.operationId;
        const priorIntent = wireOperationIntents.get(opId);

        // If this operationId was already initiated in this session with a DIFFERENT full
        // capture intent (target, strategy, name, origin, kind, fieldName, or destination),
        // NEVER reconcile by operationId alone — reject immediately!
        if (priorIntent !== undefined && priorIntent !== currentIntentFingerprint) {
          const now = Date.now();
          const msg = `Capture operation "${opId}" parameters do not match original capture intent`;
          return {
            rpcVersion: 1,
            ok: false,
            error: { code: "operation_parameter_mismatch", message: msg },
            receipt: {
              version: 1,
              callId: requestId,
              method,
              status: "refused",
              code: "operation_parameter_mismatch",
              message: msg,
              principal: { agentId: "sdk-client", clientId: sessionId },
              startedAt: now,
              finishedAt: now,
            },
          };
        }

        const flushPendingConfirmOrReturnUnknown = async (
          entryId: string,
        ): Promise<ClientRpcReply<TResult> | null> => {
          const pendingConfirm = pendingBrokerConfirmations.get(opId);
          const token = pendingConfirm?.confirmToken ?? wireConfirmTokens.get(opId);
          if (pendingConfirm !== undefined || token !== undefined) {
            const ack = await confirmWireCaptureWithRetry(opId, token!, {
              stored: true,
              entryId,
              outcome: "committed",
              paramsFingerprint: currentIntentFingerprint,
            });
            if (ack.mismatchError !== undefined) {
              const now = Date.now();
              return {
                rpcVersion: 1,
                ok: false,
                error: ack.mismatchError,
                receipt: {
                  version: 1,
                  callId: requestId,
                  method,
                  status: "refused",
                  code: ack.mismatchError.code,
                  message: ack.mismatchError.message,
                  principal: { agentId: "sdk-client", clientId: sessionId },
                  startedAt: now,
                  finishedAt: now,
                },
              };
            }
            if (!ack.confirmed) {
              const now = Date.now();
              const msg = `Capture sink committed operation ${opId}, but broker confirmation failed; retry with the same operationId to reconcile`;
              return {
                rpcVersion: 1,
                ok: false,
                error: { code: "outcome_unknown", message: msg },
                receipt: {
                  version: 1,
                  callId: requestId,
                  method,
                  status: "outcome_unknown",
                  code: "outcome_unknown",
                  message: msg,
                  reconciliationRequired: true,
                  principal: { agentId: "sdk-client", clientId: sessionId },
                  startedAt: now,
                  finishedAt: now,
                },
              };
            }
            wireConfirmTokens.delete(opId);
          }
          return null;
        };

        const cached = localCommittedOps.get(opId);
        if (cached !== undefined && cached.intentFingerprint === currentIntentFingerprint) {
          const confirmErr = await flushPendingConfirmOrReturnUnknown(cached.entryId);
          if (confirmErr !== null) return confirmErr;
          const now = Date.now();
          const reconciledResult: CaptureFromPageResult = {
            captured: true,
            stored: true,
            created: false,
            reconciled: true,
            operationId: opId,
            entryId: cached.entryId,
            destination: "caller_sink",
            fieldNames: [...cached.fieldNames],
            origin: cached.origin,
          };
          return {
            rpcVersion: 1,
            ok: true,
            result: reconciledResult as unknown as TResult,
            receipt: {
              version: 1,
              callId: requestId,
              method,
              status: "ok",
              principal: { agentId: "sdk-client", clientId: sessionId },
              startedAt: now,
              finishedAt: now,
            },
          };
        }
        // Only invoke local `sink.reconcile(opId)` BEFORE broker RPC when this session
        // previously initiated `opId` with the exact same validated capture intent!
        // Otherwise let the broker validate the durable fingerprint and destination first.
        if (
          priorIntent !== undefined &&
          priorIntent === currentIntentFingerprint &&
          localCallerSink.reconcile !== undefined
        ) {
          const reconciled = await localCallerSink.reconcile(opId);
          if (
            reconciled !== null &&
            typeof reconciled.entryId === "string" &&
            reconciled.entryId.length > 0
          ) {
            const origin = typeof params.expectedOrigin === "string" ? params.expectedOrigin : "";
            const fieldName = typeof params.fieldName === "string" ? params.fieldName : "api_key";
            localCommittedOps.set(opId, {
              entryId: reconciled.entryId,
              fieldNames: [fieldName],
              origin,
              intentFingerprint: currentIntentFingerprint,
            });
            const confirmErr = await flushPendingConfirmOrReturnUnknown(reconciled.entryId);
            if (confirmErr !== null) return confirmErr;
            const now = Date.now();
            const reconciledResult: CaptureFromPageResult = {
              captured: true,
              stored: true,
              created: false,
              reconciled: true,
              operationId: opId,
              entryId: reconciled.entryId,
              destination: "caller_sink",
              fieldNames: [fieldName],
              origin,
            };
            return {
              rpcVersion: 1,
              ok: true,
              result: reconciledResult as unknown as TResult,
              receipt: {
                version: 1,
                callId: requestId,
                method,
                status: "ok",
                principal: { agentId: "sdk-client", clientId: sessionId },
                startedAt: now,
                finishedAt: now,
              },
            };
          }
        }
      }

      const rawResp = await transport.rpc({ sessionId, method, params }, requestId, signal);
      const { callerSinkDelivery, ...safeResp } = rawResp;

      if (callerSinkDelivery !== undefined) {
        wireConfirmTokens.set(callerSinkDelivery.operationId, callerSinkDelivery.confirmToken);
        if (currentIntentFingerprint !== null) {
          wireOperationIntents.set(callerSinkDelivery.operationId, currentIntentFingerprint);
        }
        if (localCallerSink === undefined) {
          await confirmWireCaptureWithRetry(
            callerSinkDelivery.operationId,
            callerSinkDelivery.confirmToken,
            { stored: false, outcome: "failed" },
          );
          const msg =
            "Session bound to caller_sink without a local sink callback or broker-side sink";
          return {
            rpcVersion: 1,
            ok: false,
            error: { code: "capture_sink_unconfigured", message: msg },
            receipt: {
              ...safeResp.receipt,
              status: "refused",
              code: "capture_sink_unconfigured",
              message: msg,
            },
          };
        }
        const secretValues = Object.values(callerSinkDelivery.fields);
        try {
          const stored = await localCallerSink.store({
            operationId: callerSinkDelivery.operationId,
            name: callerSinkDelivery.name,
            origin: callerSinkDelivery.origin,
            kind: callerSinkDelivery.kind,
            fields: callerSinkDelivery.fields,
            createOnly: true,
          });
          const fieldNames = Object.keys(callerSinkDelivery.fields);
          localCommittedOps.set(callerSinkDelivery.operationId, {
            entryId: stored.entryId,
            fieldNames,
            origin: callerSinkDelivery.origin,
            intentFingerprint: currentIntentFingerprint ?? "",
          });
          const ack = await confirmWireCaptureWithRetry(
            callerSinkDelivery.operationId,
            callerSinkDelivery.confirmToken,
            {
              stored: true,
              entryId: stored.entryId,
              outcome: "committed",
              ...(currentIntentFingerprint !== null
                ? { paramsFingerprint: currentIntentFingerprint }
                : {}),
            },
          );
          if (!ack.confirmed) {
            const msg = `Capture sink committed operation ${callerSinkDelivery.operationId}, but broker confirmation failed; retry with the same operationId to reconcile`;
            return {
              rpcVersion: 1,
              ok: false,
              error: { code: "outcome_unknown", message: msg },
              receipt: {
                ...safeResp.receipt,
                status: "outcome_unknown",
                code: "outcome_unknown",
                message: msg,
                reconciliationRequired: true,
              },
            };
          }
          wireConfirmTokens.delete(callerSinkDelivery.operationId);
          const baseResult: Record<string, unknown> =
            safeResp.result !== null && typeof safeResp.result === "object"
              ? { ...(safeResp.result as Record<string, unknown>) }
              : {};
          delete baseResult.pendingCallerSink;
          return {
            rpcVersion: 1,
            ok: true,
            result: {
              ...baseResult,
              captured: true,
              stored: true,
              created: stored.created ?? true,
              reconciled: false,
              operationId: callerSinkDelivery.operationId,
              entryId: stored.entryId,
              destination: "caller_sink",
              fieldNames,
              origin: callerSinkDelivery.origin,
            } as unknown as TResult,
            receipt: safeResp.receipt,
          };
        } catch (sinkErr) {
          const rawMsg = sinkErr instanceof Error ? sinkErr.message : String(sinkErr);
          const scrubbed = scrubLiterals(rawMsg, secretValues);
          const isCollision =
            sinkErr instanceof BrokerRefusal && sinkErr.code === "credential_already_exists";
          await confirmWireCaptureWithRetry(
            callerSinkDelivery.operationId,
            callerSinkDelivery.confirmToken,
            { stored: false, outcome: isCollision ? "failed" : "ambiguous" },
          );
          if (isCollision) {
            wireConfirmTokens.delete(callerSinkDelivery.operationId);
            return {
              rpcVersion: 1,
              ok: false,
              error: { code: sinkErr.code, message: scrubbed },
              receipt: {
                ...safeResp.receipt,
                status: "refused",
                code: sinkErr.code,
                message: scrubbed,
              },
            };
          }
          const msg = `Capture sink acknowledgement ambiguous for operation ${callerSinkDelivery.operationId}: ${scrubbed}`;
          return {
            rpcVersion: 1,
            ok: false,
            error: { code: "outcome_unknown", message: msg },
            receipt: {
              ...safeResp.receipt,
              status: "outcome_unknown",
              code: "outcome_unknown",
              message: msg,
              reconciliationRequired: true,
            },
          };
        }
      }

      if (
        method === "vault.captureFromPage" &&
        safeResp.ok &&
        safeResp.result !== null &&
        typeof safeResp.result === "object" &&
        (safeResp.result as { pendingCallerSink?: boolean }).pendingCallerSink === true
      ) {
        const msg =
          "Broker awaited caller_sink confirmation but no delivery envelope was received";
        return {
          rpcVersion: 1,
          ok: false,
          error: { code: "capture_sink_unconfigured", message: msg },
          receipt: {
            ...safeResp.receipt,
            status: "refused",
            code: "capture_sink_unconfigured",
            message: msg,
          },
        };
      }

      return {
        rpcVersion: 1,
        ok: safeResp.ok,
        ...(safeResp.ok ? { result: safeResp.result as TResult } : {}),
        ...(safeResp.error !== undefined ? { error: safeResp.error } : {}),
        receipt: safeResp.receipt,
      };
    } finally {
      composed?.dispose();
    }
  };

  const session: SquireClientSession = {
    sdkVersion: CLIENT_SDK_VERSION,
    sessionId,
    capabilities: frozenCaps,
    captureDestination: wireDestination,
    initialObservation,
    get isClosed() {
      return closed;
    },
    rpc,
    pages: (opts) => rpc("browser.pages", {}, opts),
    currentPage: (opts) => rpc("browser.currentPage", {}, opts),
    newPage: (params, opts) =>
      rpc("browser.newPage", params?.url !== undefined ? { url: params.url } : {}, opts),
    closePage: (pageId, opts) => rpc("browser.closePage", { pageId }, opts),
    navigate: (url, params, opts) => rpc("page.navigate", { url, ...(params ?? {}) }, opts),
    observe: (params, opts) => rpc("page.observe", { ...(params ?? {}) }, opts),
    click: (target, params, opts) => rpc("page.click", { target, ...(params ?? {}) }, opts),
    type: (target, text, params, opts) =>
      rpc("page.type", { target, text, ...(params ?? {}) }, opts),
    select: (target, optionMatcher, params, opts) =>
      rpc(
        "page.select",
        {
          target,
          ...(optionMatcher !== undefined ? { optionMatcher } : {}),
          ...(params ?? {}),
        },
        opts,
      ),
    press: (key, params, opts) => rpc("page.press", { key, ...(params ?? {}) }, opts),
    scroll: (direction, params, opts) =>
      rpc("page.scroll", { direction, ...(params ?? {}) }, opts),
    screenshot: (params, opts) => rpc("page.screenshot", { ...(params ?? {}) }, opts),
    frames: (params, opts) => rpc("page.frames", { ...(params ?? {}) }, opts),
    share: (params, opts) => rpc("page.share", { ...(params ?? {}) }, opts),
    stopShare: (params, opts) => rpc("page.stopShare", { ...(params ?? {}) }, opts),
    shareStatus: (opts) => rpc("page.shareStatus", {}, opts),
    dialogs: (params, opts) => rpc("page.dialogs", { ...(params ?? {}) }, opts),
    answerDialog: (action, params, opts) =>
      rpc("page.answerDialog", { action, ...(params ?? {}) }, opts),
    vaultList: (filter, opts) => rpc("vault.list", { ...(filter ?? {}) }, opts),
    vaultLogin: (params, opts) =>
      rpc("vault.login", params as unknown as Record<string, unknown>, opts),
    vaultOtp: (params, opts) =>
      rpc("vault.otp", params as unknown as Record<string, unknown>, opts),
    vaultCaptureFromPage: (params, opts) =>
      rpc("vault.captureFromPage", params as unknown as Record<string, unknown>, opts),
    vaultFetch: (params, opts) =>
      rpc("vault.fetch", params as unknown as Record<string, unknown>, opts),
    vaultGrant: (params, opts) => rpc("vault.grant", params, opts),
    vaultRevoke: (approvalId, reason, opts) =>
      rpc(
        "vault.revoke",
        { approvalId, ...(reason !== undefined ? { reason } : {}) },
        opts,
      ),
    vaultReveal: (params, opts) =>
      rpc("vault.reveal", params as unknown as Record<string, unknown>, opts),
    vaultPay: (params, opts) => rpc("vault.pay", params, opts),
    handoff: async (opts) => {
      if (closed) throw new BrokerRefusal("stale_lease", "Client session is closed");
      if (typeof transport.handoffSession !== "function") {
        throw new BrokerRefusal(
          "handoff_unsupported",
          "Configured broker transport does not support session handoff",
        );
      }
      const composed = composeSignal(opts?.signal);
      try {
        const res = await transport.handoffSession(
          sessionId,
          opts?.requestId ?? randomUUID(),
          composed?.signal,
        );
        closed = true;
        return res;
      } finally {
        composed?.dispose();
      }
    },
    close: async (opts) => {
      if (closed) return;
      closed = true;
      const composed = composeSignal(opts?.signal);
      try {
        await transport
          .closeReplSession(
            sessionId,
            opts?.requestId ?? randomUUID(),
            composed?.signal,
            options.onNotification,
          )
          .catch(() => undefined);
      } finally {
        composed?.dispose();
        if (ownsTransport) {
          await transport.close?.().catch(() => undefined);
        }
      }
    },
  };

  return session;
}
