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
import { OperatorForwarder, type OperatorRpcTransport } from "./bot/broker/forwarder.js";
import {
  normalizeAllowedCookieOrigins,
  supportsBrokerClientSdkV1,
  supportsBrokerMultiSessionV1,
  supportsBrokerRpcV1,
  type BrokerAccount,
  type BrokerCallReceipt,
  type BrokerCapabilities,
  type ConnectResult,
  type BrokerRpcMethod,
  type BrokerRpcResponse,
  type GitHubAccountIdentity,
  type GoogleAccountIdentity,
  type NeedsOwnerActionStatus,
  type ProfileProviderIdentities,
  type ProfileSummary,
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
import type {
  CaptchaVisionAction,
  CaptchaVisionChallenge,
  CaptchaVisionSolver,
} from "./bot/driver/squirewright/captcha-tier1.js";
import { composeOperatorSignals } from "./bot/request-cancellation.js";
import type { CallerCaptureSink, VaultProviderId } from "./bot/vault/types.js";
import { createSessionGuard, type SessionGuard } from "./session-guard.js";
import { normalizeProfileSelection } from "./bot/profile-path.js";
import { resolveProfileFromEnv } from "./profile-env.js";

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
  CaptchaVisionAction,
  CaptchaVisionChallenge,
  CaptchaVisionSolver,
  BrokerCapabilities,
  ConnectResult,
  BrokerNotifier,
  BrokerRpcMethod,
  BrokerRpcResponse,
  CallerCaptureSink,
  FrameTarget,
  GitHubAccountIdentity,
  GoogleAccountIdentity,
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
  ProfileProviderIdentities,
  ProfileSummary,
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
      /** Optional stable sink identifier (defaults to `"default"` when omitted or blank). */
      readonly sinkId?: string;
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
  /**
   * Optional per-session origin allowlist for outbound `Cookie` headers.
   * Enforced inside the broker via CDP `Fetch` on this session's target family
   * by stripping `Cookie` headers on requests outside these origins while
   * preserving the single physical Chrome profile per broker.
   */
  readonly allowedCookieOrigins?: readonly string[];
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
  /**
   * Optional vision solver for image-grid / distorted-text CAPTCHAs. When the
   * broker surfaces a cropped `captchaVisionChallenge` (session open,
   * `navigate`, or `click`), the client calls it and applies the answer with
   * normal `page.click` / `page.type` primitives, for at most 2 waves. Point
   * answers are mapped to the tile containing them. The outcome is reported as
   * `captchaVision` on the returned result (and on `initialObservation`).
   */
  readonly captchaVisionSolver?: CaptchaVisionSolver;
}

/** Outcome of the client-side vision CAPTCHA loop. */
export interface ClientCaptchaVisionOutcome {
  readonly status: "solved" | "needs_owner_action" | "declined" | "failed";
  readonly waves: number;
  readonly needsOwnerAction?: Record<string, unknown>;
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
  | { readonly operationId: string; readonly targetRef: string };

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
  /** Distinguishes multiple keys stored under the same name (1–60 chars). */
  readonly label?: string;
  readonly kind?: "api_key" | "login" | "note";
  readonly apiHosts?: readonly string[];
  readonly fieldName?: string;
  /** Egress auth injection shape: `bearer`, `header:<name>`, or `query:<param>`. Not allowed with `kind: "login"`. */
  readonly authShape?: string;
  readonly operationId: string;
}

export interface CaptureFromPageResult {
  readonly allowedHosts?: readonly string[];
  readonly captured: true;
  readonly stored: true;
  readonly created: boolean;
  readonly reconciled: boolean;
  readonly operationId: string;
  readonly entryId: string;
  readonly destination: string;
  readonly fieldNames: readonly string[];
  readonly origin: string;
  readonly label?: string;
}

/** Page scope metadata attached to every `page.observe()` result. */
export interface ObservedPageMeta {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly origin: string;
  /** Full URL, or only the origin when the observe ran restricted. */
  readonly url: string;
  /** Omitted when the observe ran restricted. */
  readonly title?: string;
}

export type ObservedPageCapture = PageCapture & ObservedPageMeta;

export interface GmailVerificationOptions {
  /** Time the provider was asked to send the message, in Unix milliseconds. */
  readonly since?: number;
  /** Optional exact signup address, including any plus alias. */
  readonly recipient?: string;
}

export interface VaultVerifyEmailParams {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly topOrigin: string;
  readonly gmail?: GmailVerificationOptions;
}

export type VaultVerifyEmailResult =
  | { readonly opened: true; readonly status: "opened" }
  | { readonly opened: false; readonly status: "unavailable" | "ambiguous" | "signed_out" };

export interface VaultOtpParams {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly sourceId?: string;
  readonly provider?: VaultProviderId;
  readonly account?: string;
  readonly approvalId?: string;
  readonly reason?: string;
  /** Explicitly use the broker profile's signed-in Gmail in place of vault OTP selectors. */
  readonly gmail?: GmailVerificationOptions;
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
      readonly status: "unavailable" | "expired" | "denied" | "ambiguous" | "approval_pending";
      readonly code:
        | "otp_unavailable"
        | "otp_expired"
        | "otp_denied"
        | "otp_ambiguous"
        | "otp_approval_pending";
      readonly reason: string;
      readonly candidateCount?: number;
      readonly approvalId?: string;
      readonly approvalUrl?: string;
      readonly expiresAt?: string;
      readonly receiptId: string;
    };

export interface VaultEnrollTotpParams {
  readonly sourceId?: string;
  readonly service?: string;
  readonly reference?: string;
  readonly name?: string;
  readonly secret: string;
  readonly origin?: string;
  readonly provider?: VaultProviderId;
  readonly account?: string;
}

export interface VaultEnrollTotpResult {
  readonly enrolled: true;
  readonly reference: string;
  readonly hasTotp: true;
  readonly provider?: VaultProviderId;
}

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
  identities(options?: ClientRpcCallOptions): Promise<ClientRpcReply<ProfileProviderIdentities>>;
  navigate(
    url: string,
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  observe(
    params?: ObserveParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<ObservedPageCapture>>;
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
    params?: PageScopeParams & {
      readonly reason?: string;
      readonly foreground?: boolean;
      readonly mode?: "watch" | "takeover";
      readonly notify?: "none" | "auto" | "telegram" | "email";
      readonly waitForHandback?: boolean;
    },
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<Record<string, unknown>>>;
  stopShare(
    params?: PageScopeParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly stopped: true }>>;
  shareStatus(
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<{ readonly active: boolean }>>;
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
  vaultEnrollTotp(
    params: VaultEnrollTotpParams,
    options?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<VaultEnrollTotpResult>>;
  vaultVerifyEmail(
    params: VaultVerifyEmailParams,
    opts?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<VaultVerifyEmailResult>>;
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
  handoff(options?: ClientRpcCallOptions): Promise<{
    readonly sessionId: string;
    readonly resumeToken: string;
    readonly handedOff: true;
  }>;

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
  const sinkId =
    typeof dest.sinkId === "string" && dest.sinkId.trim().length > 0
      ? dest.sinkId.trim()
      : "default";
  return Object.freeze({
    kind: "caller_sink" as const,
    sinkId,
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
 * Guard for a session on a named profile (explicit or from
 * TRUSTY_SQUIRE_PROFILE): it serves only the account bound to that profile and refuses (never returns null) when the
 * profile, its binding, or that account's session is missing, so the broker is
 * never reached without the pinned account.
 */
function pinnedProfileGuard(profile: string): Pick<SessionGuard, "bind"> {
  const guard = createSessionGuard({ profile });
  return {
    bind: async () => {
      const session = await guard.bind();
      if (session?.agent_session_token === undefined || session.account_id === undefined) {
        throw new BrokerRefusal(
          "account_session_missing",
          `Profile "${profile}" is bound to account ${guard.boundAccountId() ?? "(unknown)"}, ` +
            `but that account has no session on this machine. Run ` +
            `\`npx @trusty-squire/mcp connect --profile-name=${profile}\`. Refusing to fall back to the default account.`,
        );
      }
      return session;
    },
  };
}

/**
 * Open a hardened Squire v2 SDK session over `rpcV1`.
 *
 * Negotiates `clientSdkV1` capability before opening the session and fails fast
 * with `BrokerRefusal("broker_upgrade_required", ...)` if connected to an older broker.
 */
export async function openSession(options: OpenClientSessionOptions): Promise<SquireClientSession> {
  if (typeof options.url !== "string" || options.url.trim().length === 0) {
    throw new BrokerRefusal("invalid_arguments", "openSession requires a non-empty url");
  }
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new BrokerRefusal("cancelled", "openSession cancelled");
  }
  let normalizedAllowedCookieOrigins: string[] | undefined;
  if (options.allowedCookieOrigins !== undefined) {
    try {
      normalizedAllowedCookieOrigins = normalizeAllowedCookieOrigins(options.allowedCookieOrigins);
    } catch (err) {
      throw new BrokerRefusal(
        "invalid_arguments",
        err instanceof Error ? err.message : "Invalid allowedCookieOrigins",
      );
    }
  }

  // An explicit profile, ephemeral context, guard or account wins over
  // TRUSTY_SQUIRE_PROFILE. "default" (or unset) keeps the default profile.
  const envProfile =
    options.profile === undefined && options.ephemeral !== true
      ? resolveProfileFromEnv()
      : undefined;
  const selection = normalizeProfileSelection(options.profile) ?? envProfile;
  const profile = selection === "default" ? undefined : selection;
  let guard: Pick<SessionGuard, "bind"> | undefined = options.guard;
  // An injected transport owns account selection, so an explicit profile is
  // only bound here when openSession builds the transport itself. A profile
  // pinned by TRUSTY_SQUIRE_PROFILE is checked with any transport, so a pinned
  // process never runs with a missing or unbound profile.
  if (
    guard === undefined &&
    options.account === undefined &&
    profile !== undefined &&
    profile !== "default" &&
    (options.transport === undefined || envProfile !== undefined)
  ) {
    guard = pinnedProfileGuard(profile);
    // Fail closed before touching the broker.
    await guard.bind();
  }

  const ownsTransport = options.transport === undefined;
  const transport: OperatorRpcTransport =
    options.transport ??
    new OperatorForwarder(
      options.socketPath ?? resolveBrokerSocket(),
      guard ?? (options.account === undefined
        ? createSessionGuard({ profile: null })
        : defaultGuardForAccount(options.account)),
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
        ...(profile !== undefined ? { profile } : {}),
        ...(options.ephemeral === true ? { ephemeral: true } : {}),
        ...(options.ephemeralIdleTtlMs !== undefined
          ? { ephemeralIdleTtlMs: options.ephemeralIdleTtlMs }
          : {}),
        ...(options.background !== undefined ? { background: options.background } : {}),
        ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
        captureDestination: wireDestination,
        ...(options.restrictedObserve === true ? { restrictedObserve: true } : {}),
        ...(normalizedAllowedCookieOrigins !== undefined
          ? { allowedCookieOrigins: normalizedAllowedCookieOrigins }
          : {}),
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

  const localCommittedOps = new Map<
    string,
    { entryId: string; fieldNames: readonly string[]; origin: string; intentFingerprint: string }
  >();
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

      // Always send the RPC to the broker FIRST so the broker validates live page/frame
      // scope (`contextId`, `pageId`, `docGen`, `frameDocGen`), single target form,
      // destination custody, and durable canonical fingerprint before any reconciliation.
      const rawResp = await transport.rpc({ sessionId, method, params }, requestId, signal);
      const { callerSinkDelivery, callerSinkReconcile, ...safeResp } = rawResp;

      if (callerSinkReconcile !== undefined) {
        const opId = callerSinkReconcile.operationId;
        const expectedFp = callerSinkReconcile.paramsFingerprint;
        if (localCallerSink === undefined) {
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
        let resolvedEntryId: string | null = null;
        const cached = localCommittedOps.get(opId);
        if (cached !== undefined && cached.intentFingerprint === expectedFp) {
          resolvedEntryId = cached.entryId;
        } else if (localCallerSink.reconcile !== undefined) {
          try {
            const reconciled = await localCallerSink.reconcile(opId);
            if (
              reconciled !== null &&
              typeof reconciled.entryId === "string" &&
              reconciled.entryId.length > 0
            ) {
              resolvedEntryId = reconciled.entryId;
            }
          } catch {
            // Reconcile threw: keep ambiguous and surface outcome_unknown.
          }
        }
        if (resolvedEntryId === null) {
          const msg = `Capture operation "${opId}" remains ambiguous and locked until reconciled`;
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
        localCommittedOps.set(opId, {
          entryId: resolvedEntryId,
          fieldNames: [...callerSinkReconcile.fieldNames],
          origin: callerSinkReconcile.origin,
          intentFingerprint: expectedFp,
        });
        const ack = await confirmWireCaptureWithRetry(opId, callerSinkReconcile.confirmToken, {
          stored: true,
          entryId: resolvedEntryId,
          outcome: "committed",
          paramsFingerprint: expectedFp,
        });
        if (ack.mismatchError !== undefined) {
          return {
            rpcVersion: 1,
            ok: false,
            error: ack.mismatchError,
            receipt: {
              ...safeResp.receipt,
              status: "refused",
              code: ack.mismatchError.code,
              message: ack.mismatchError.message,
            },
          };
        }
        if (!ack.confirmed) {
          const msg = `Capture sink committed operation ${opId}, but broker confirmation failed; retry with the same operationId to reconcile`;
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
        return {
          rpcVersion: 1,
          ok: true,
          result: {
            captured: true,
            stored: true,
            created: false,
            reconciled: true,
            operationId: opId,
            entryId: resolvedEntryId,
            destination: "caller_sink",
            fieldNames: [...callerSinkReconcile.fieldNames],
            origin: callerSinkReconcile.origin,
          } as unknown as TResult,
          receipt: safeResp.receipt,
        };
      }

      if (callerSinkDelivery !== undefined) {
        const deliveryFingerprint = callerSinkDelivery.paramsFingerprint;
        if (localCallerSink === undefined) {
          await confirmWireCaptureWithRetry(
            callerSinkDelivery.operationId,
            callerSinkDelivery.confirmToken,
            {
              stored: false,
              outcome: "failed",
              paramsFingerprint: deliveryFingerprint,
            },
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
            ...(callerSinkDelivery.apiHosts ? { apiHosts: callerSinkDelivery.apiHosts } : {}),
            fields: callerSinkDelivery.fields,
            ...(callerSinkDelivery.label !== undefined ? { label: callerSinkDelivery.label } : {}),
            ...(callerSinkDelivery.authShape !== undefined
              ? { authShape: callerSinkDelivery.authShape }
              : {}),
            createOnly: true,
          });
          const fieldNames = Object.keys(callerSinkDelivery.fields);
          localCommittedOps.set(callerSinkDelivery.operationId, {
            entryId: stored.entryId,
            fieldNames,
            origin: callerSinkDelivery.origin,
            intentFingerprint: deliveryFingerprint,
          });
          const ack = await confirmWireCaptureWithRetry(
            callerSinkDelivery.operationId,
            callerSinkDelivery.confirmToken,
            {
              stored: true,
              entryId: stored.entryId,
              outcome: "committed",
              paramsFingerprint: deliveryFingerprint,
            },
          );
          if (ack.mismatchError !== undefined) {
            return {
              rpcVersion: 1,
              ok: false,
              error: ack.mismatchError,
              receipt: {
                ...safeResp.receipt,
                status: "refused",
                code: ack.mismatchError.code,
                message: ack.mismatchError.message,
              },
            };
          }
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
            {
              stored: false,
              outcome: isCollision ? "failed" : "ambiguous",
              paramsFingerprint: deliveryFingerprint,
            },
          );
          if (isCollision) {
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
        const msg = "Broker awaited caller_sink confirmation but no delivery envelope was received";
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

  const solveCaptchaVision = options.captchaVisionSolver;
  let captchaVisionBusy = false;

  const readChallenge = (result: unknown): CaptchaVisionChallenge | null => {
    if (result === null || typeof result !== "object") return null;
    const c = (result as { captchaVisionChallenge?: unknown }).captchaVisionChallenge;
    return c !== null && typeof c === "object" ? (c as CaptchaVisionChallenge) : null;
  };

  const scopeFrom = (result: unknown, fallback: PageScopeParams | undefined): PageScopeParams => {
    const r = (result ?? {}) as { contextId?: unknown; pageId?: unknown; docGen?: unknown };
    if (typeof r.contextId === "string" && typeof r.pageId === "string") {
      return {
        contextId: r.contextId,
        pageId: r.pageId,
        ...(typeof r.docGen === "number" ? { docGen: r.docGen } : {}),
      };
    }
    if (fallback === undefined) return {};
    return {
      ...fallback,
      ...(typeof r.docGen === "number" && fallback.docGen !== undefined
        ? { docGen: r.docGen }
        : {}),
    };
  };

  const tileForPoint = (
    challenge: CaptchaVisionChallenge,
    point: { x: number; y: number },
  ): number | null => {
    const hit = challenge.tiles.find(
      (t) =>
        point.x >= t.bounds.x &&
        point.x <= t.bounds.x + t.bounds.width &&
        point.y >= t.bounds.y &&
        point.y <= t.bounds.y + t.bounds.height,
    );
    return hit?.index ?? null;
  };

  /**
   * Client-side bounded vision CAPTCHA loop (max 2 waves). The broker owns the
   * authoritative per-document wave ceiling and the screenshot fence; this loop
   * only answers challenges the broker chose to surface.
   */
  const runCaptchaVision = async (
    first: CaptchaVisionChallenge,
    scope: PageScopeParams,
    callOpts?: ClientRpcCallOptions,
  ): Promise<ClientCaptchaVisionOutcome> => {
    let challenge: CaptchaVisionChallenge | null = first;
    let waves = 0;
    const composed = composeSignal(callOpts?.signal);
    const signal = composed?.signal;
    const sub = signal !== undefined ? { signal } : undefined;
    try {
      while (challenge !== null) {
        if (waves >= 2) return { status: "needs_owner_action", waves };
        waves += 1;
        let action: CaptchaVisionAction | null;
        try {
          action = await solveCaptchaVision!(challenge, sub ?? {});
        } catch {
          return { status: "failed", waves };
        }
        if (action === null || action.giveUp === true) return { status: "declined", waves };

        const tiles = new Set<number>(action.tiles ?? []);
        for (const p of action.points ?? []) {
          const idx = tileForPoint(challenge, p);
          if (idx !== null) tiles.add(idx);
        }
        for (const idx of tiles) {
          const tile = challenge.tiles[idx];
          if (tile === undefined) continue;
          const r = await rpc("page.click", { target: tile.target, ...scope }, sub);
          if (!r.ok) return { status: "failed", waves };
        }
        if (typeof action.text === "string" && action.text.length > 0) {
          if (challenge.textInput === undefined) return { status: "failed", waves };
          const r = await rpc(
            "page.type",
            { target: challenge.textInput.target, text: action.text, ...scope },
            sub,
          );
          if (!r.ok) return { status: "failed", waves };
        }
        if (action.submit === false) return { status: "failed", waves };
        const submitted =
          challenge.verify !== undefined
            ? await rpc("page.click", { target: challenge.verify.target, ...scope }, sub)
            : await rpc("page.press", { key: "Enter", ...scope }, sub);
        if (!submitted.ok) return { status: "failed", waves };
        const res = submitted.result as Record<string, unknown> | undefined;
        if (res?.status === "needs_owner_action") {
          return { status: "needs_owner_action", waves, needsOwnerAction: res };
        }
        scope = scopeFrom(res, scope);
        challenge = readChallenge(res);
      }
      return { status: "solved", waves };
    } finally {
      composed?.dispose();
    }
  };

  const withCaptchaVision = async <T>(
    reply: ClientRpcReply<T>,
    scope: PageScopeParams | undefined,
    callOpts?: ClientRpcCallOptions,
  ): Promise<ClientRpcReply<T>> => {
    if (solveCaptchaVision === undefined || captchaVisionBusy || !reply.ok) return reply;
    const challenge = readChallenge(reply.result);
    if (challenge === null) return reply;
    captchaVisionBusy = true;
    try {
      const outcome = await runCaptchaVision(challenge, scopeFrom(reply.result, scope), callOpts);
      return {
        ...reply,
        result: { ...(reply.result as Record<string, unknown>), captchaVision: outcome } as T,
      };
    } finally {
      captchaVisionBusy = false;
    }
  };

  let effectiveInitialObservation = initialObservation;
  const initialChallenge = readChallenge(initialObservation);
  if (solveCaptchaVision !== undefined && initialChallenge !== null) {
    captchaVisionBusy = true;
    try {
      const outcome = await runCaptchaVision(initialChallenge, {});
      effectiveInitialObservation = { ...initialObservation, captchaVision: outcome };
    } catch (err) {
      if (options.signal?.aborted) throw err;
      effectiveInitialObservation = {
        ...initialObservation,
        captchaVision: { status: "failed", waves: 0 } satisfies ClientCaptchaVisionOutcome,
      };
    } finally {
      captchaVisionBusy = false;
    }
  }

  const session: SquireClientSession = {
    sdkVersion: CLIENT_SDK_VERSION,
    sessionId,
    capabilities: frozenCaps,
    captureDestination: wireDestination,
    initialObservation: effectiveInitialObservation,
    get isClosed() {
      return closed;
    },
    rpc,
    pages: (opts) => rpc("browser.pages", {}, opts),
    currentPage: (opts) => rpc("browser.currentPage", {}, opts),
    newPage: (params, opts) =>
      rpc("browser.newPage", params?.url !== undefined ? { url: params.url } : {}, opts),
    closePage: (pageId, opts) => rpc("browser.closePage", { pageId }, opts),
    identities: (opts) => rpc("browser.identities", {}, opts),
    navigate: async (url, params, opts) =>
      await withCaptchaVision(
        await rpc<Record<string, unknown>>("page.navigate", { url, ...(params ?? {}) }, opts),
        params,
        opts,
      ),
    observe: (params, opts) => rpc("page.observe", { ...(params ?? {}) }, opts),
    click: async (target, params, opts) => {
      const scope: PageScopeParams = {
        ...(params?.contextId !== undefined ? { contextId: params.contextId } : {}),
        ...(params?.pageId !== undefined ? { pageId: params.pageId } : {}),
        ...(params?.docGen !== undefined ? { docGen: params.docGen } : {}),
      };
      return await withCaptchaVision(
        await rpc<Record<string, unknown>>("page.click", { target, ...(params ?? {}) }, opts),
        scope,
        opts,
      );
    },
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
    scroll: (direction, params, opts) => rpc("page.scroll", { direction, ...(params ?? {}) }, opts),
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
    vaultEnrollTotp: (params, opts) =>
      rpc("vault.enrollTotp", params as unknown as Record<string, unknown>, opts),
    vaultVerifyEmail: (params, opts) =>
      rpc("vault.verifyEmail", params as unknown as Record<string, unknown>, opts),
    vaultCaptureFromPage: (params, opts) =>
      rpc("vault.captureFromPage", params as unknown as Record<string, unknown>, opts),
    vaultFetch: (params, opts) =>
      rpc("vault.fetch", params as unknown as Record<string, unknown>, opts),
    vaultGrant: (params, opts) => rpc("vault.grant", params, opts),
    vaultRevoke: (approvalId, reason, opts) =>
      rpc("vault.revoke", { approvalId, ...(reason !== undefined ? { reason } : {}) }, opts),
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
