// Contract B — the broker wire protocol (frozen).
//
// The wire used to carry six bespoke methods: `hello`, `tool`, `cancel`,
// `client_close`, `maintenance`, `resume`. They actually express four
// operations (`maintenance`/`resume` expressed a connect-only drain window
// that no longer exists at all: connect now rides the shared browser as an
// ordinary client instead of draining it):
//
//   hello                        -> connect
//   tool{name:"operate_start"}   -> open
//   tool{name,args}              -> command   (the only place a tool name appears)
//   tool{name:"operate_finish"}  -> close{ sessionId, args }
//   client_close                 -> close{}   (ends the connection: the lease boundary)
//   cancel                       -> the reserved `abort` control frame
//
// Framing, MAX_FRAME, the `{ id, error: { code, message } }` error shape, the
// 512-entry retained-result replay guard, the 5 s connection-session grace
// timer and the reserved `abort` control frame (per-request cancellation keyed
// on the request frame id) are transport/implementation policy, not part of
// this contract. They stay behind it.
//
// The session id is the only handle that crosses the wire; the broker keeps the
// Page and Browser. Notifications travel on the originating command's stream.
//
// `ceremony` is connect's one method: the daemon runs the install sign-in end
// to end (broker/ceremony.ts defines its request and its answer), so connect
// starts or reads it and returns without holding a session of its own.

import { createHash } from "node:crypto";
import type {
  ActionTabLineageEntry,
  DocumentGeneration,
  OpaqueContextId,
  OpaquePageId,
} from "../driver/types.js";
export type {
  GitHubAccountIdentity,
  GoogleAccountIdentity,
  ProfileProviderIdentities,
  ProfileSummary,
} from "../provider-identity.js";

/** The broker wire methods: `connect`, `open`, `rpc`, `close`, `status`, `ceremony`, `handoff`, `resume`. */
export type BrokerWireMethod =
  | "connect"
  | "open"
  | "close"
  | "status"
  | "ceremony"
  | "rpc"
  | "handoff"
  | "resume";

/** Detach an owned session so another authorized invocation of the same user/agent can resume it. */
export interface HandoffRequest {
  readonly sessionId: string;
  readonly account?: BrokerAccount;
}

export interface HandoffResult {
  readonly sessionId: string;
  readonly resumeToken: string;
  readonly handedOff: true;
}

/** Claim a previously handed-off session on a new broker wire connection. */
export interface ResumeRequest {
  readonly sessionId: string;
  readonly resumeToken: string;
  readonly account?: BrokerAccount;
}

export interface ResumeResult {
  readonly sessionId: string;
  readonly resumed: true;
}

/** Versioned `rpc` wire request routed to a session's `ReplBrokerBridge` (or sessionless vault RPC). */
export interface BrokerRpcRequest {
  readonly rpcVersion: 1;
  readonly sessionId?: string;
  readonly method: BrokerRpcMethod;
  readonly params: Record<string, unknown>;
  readonly account?: BrokerAccount;
}

/** Session-bound credential capture destination configured ONLY at trusted session open (immutable thereafter). */
export type SessionCaptureDestination =
  | {
      readonly kind: "vault";
      readonly provider: "squire" | "1password" | "bitwarden";
      readonly account?: string;
    }
  | {
      readonly kind: "caller_sink";
      /** Optional stable sink identifier (defaults to `"default"` when omitted or blank). */
      readonly sinkId?: string;
    };

/** Tab lineage descriptor emitted on action receipts with callback query/fragment scrubbed. */
export type TabLineageEntry = ActionTabLineageEntry;

/** Private wire-only sink delivery envelope stripped by the trusted SDK client before returning opaque receipts. */
export interface BrokerCallerSinkDelivery {
  readonly operationId: string;
  /** Per-operation random token proving the trusted SDK received this envelope before confirming storage. */
  readonly confirmToken: string;
  /** Broker-issued canonical capture intent fingerprint echoed back on confirmation. */
  readonly paramsFingerprint: string;
  readonly name: string;
  readonly origin: string;
  readonly kind: "api_key" | "login" | "note";
  readonly apiHosts?: readonly string[];
  readonly fields: Record<string, string>;
  readonly label?: string;
  readonly authShape?: string;
  readonly createOnly: true;
  readonly sinkId?: string;
}

/** Private wire-only sink reconciliation envelope stripped by the trusted SDK client before returning opaque receipts. */
export interface BrokerCallerSinkReconcile {
  readonly operationId: string;
  readonly confirmToken: string;
  readonly paramsFingerprint: string;
  readonly origin: string;
  readonly fieldNames: readonly string[];
  readonly sinkId?: string;
}

/** Versioned `rpc` wire reply carrying the structured per-call receipt. */
export interface BrokerRpcResponse {
  readonly rpcVersion: 1;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly receipt: BrokerCallReceipt;
  /** Present ONLY on wire replies for sessions opened with `captureDestination: { kind: "caller_sink" }` and stripped before planner/REPL visibility. */
  readonly callerSinkDelivery?: BrokerCallerSinkDelivery;
  /** Present ONLY on wire replies when an ambiguous/in-flight `caller_sink` capture passed broker scope/fingerprint checks and requires local sink reconciliation. */
  readonly callerSinkReconcile?: BrokerCallerSinkReconcile;
}

/** Encode a session-bound capture destination as a collision-proof structured JSON tuple. */
export function encodeCaptureDestinationIdentity(dest: SessionCaptureDestination): string {
  if (dest.kind === "vault") {
    return JSON.stringify(["vault", dest.provider, dest.account ?? ""]);
  }
  const sinkId =
    typeof dest.sinkId === "string" && dest.sinkId.trim().length > 0
      ? dest.sinkId.trim()
      : "default";
  return JSON.stringify(["caller_sink", sinkId]);
}

/** Encode a capture operation journal scope key as a collision-proof structured JSON tuple. */
export function encodeCaptureOpScopeKey(parts: {
  readonly agentId: string;
  readonly accountId: string;
  readonly destinationIdentity: string;
  readonly operationId: string;
}): string {
  return JSON.stringify([
    "capture_op",
    parts.agentId,
    parts.accountId,
    parts.destinationIdentity,
    parts.operationId,
  ]);
}

/**
 * Normalize an optional capture credential label. Omitted, blank, and `"default"`
 * all mean the default label and normalize to `undefined`, so keys and
 * fingerprints for unlabeled captures keep their pre-label shape.
 */
export function normalizeCaptureLabel(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed === "default") return undefined;
  return trimmed;
}

/** Encode a create-only capture name lock scope key as a collision-proof structured JSON tuple. */
export function encodeCaptureNameScopeKey(parts: {
  readonly destinationIdentity: string;
  readonly accountId: string;
  readonly origin: string;
  readonly kind: string;
  readonly name: string;
  readonly label?: string;
}): string {
  const label = normalizeCaptureLabel(parts.label);
  return JSON.stringify([
    "capture_name",
    parts.destinationIdentity,
    parts.accountId,
    parts.origin,
    parts.kind,
    parts.name,
    ...(label !== undefined ? [label] : []),
  ]);
}

/**
 * Extract the single canonical opaque ref from `vault.captureFromPage` parameters.
 * Rejects requests that specify BOTH `elementRef` and `target` (or neither, or non-ref targets).
 */
export function extractSingleCaptureTargetRef(params: {
  readonly elementRef?: unknown;
  readonly target?: unknown;
}):
  | {
      readonly ok: true;
      readonly targetRef: string;
      readonly targetFrame?: {
        readonly frameId?: string;
        readonly framePath?: string;
        readonly frameDocGen?: number;
        readonly frameOrigin?: string;
      };
    }
  | { readonly ok: false; readonly reason: string } {
  const hasElementRef = params.elementRef !== undefined;
  const hasTarget = params.target !== undefined;
  if (hasElementRef && hasTarget) {
    return { ok: false, reason: "Provide exactly one of elementRef or target (not both)" };
  }
  if (!hasElementRef && !hasTarget) {
    return { ok: false, reason: "Provide exactly one of elementRef or target" };
  }
  if (hasElementRef) {
    if (typeof params.elementRef !== "string" || params.elementRef.length === 0) {
      return { ok: false, reason: "elementRef must be a non-empty string" };
    }
    return { ok: true, targetRef: params.elementRef };
  }
  const targetObj =
    params.target !== null && typeof params.target === "object"
      ? (params.target as Record<string, unknown>)
      : null;
  if (
    targetObj === null ||
    targetObj.kind !== "ref" ||
    typeof targetObj.ref !== "string" ||
    targetObj.ref.length === 0
  ) {
    return {
      ok: false,
      reason:
        "vault.captureFromPage requires a document-bound opaque element ref (not a raw selector)",
    };
  }
  const rawFrame =
    targetObj.frame !== null && typeof targetObj.frame === "object"
      ? (targetObj.frame as Record<string, unknown>)
      : null;
  return {
    ok: true,
    targetRef: targetObj.ref,
    ...(rawFrame !== null
      ? {
          targetFrame: {
            ...(typeof rawFrame.frameId === "string" ? { frameId: rawFrame.frameId } : {}),
            ...(typeof rawFrame.framePath === "string" ? { framePath: rawFrame.framePath } : {}),
            ...(typeof rawFrame.frameDocGen === "number"
              ? { frameDocGen: rawFrame.frameDocGen }
              : {}),
            ...(typeof rawFrame.frameOrigin === "string"
              ? { frameOrigin: rawFrame.frameOrigin }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Shared canonical capture-intent fingerprint used identically by both the broker
 * and the `@trusty-squire/mcp/client` SDK. Covers bound destination, full document
 * scope (`contextId`, `pageId`, `docGen`, `frameDocGen`), target ref, and strategy.
 */
export function computeCanonicalCaptureFingerprint(
  destinationIdentity: string,
  params: Record<string, unknown>,
): string | null {
  const extracted = extractSingleCaptureTargetRef({
    elementRef: params.elementRef,
    target: params.target,
  });
  if (!extracted.ok) return null;
  if (
    typeof params.contextId !== "string" ||
    params.contextId.length === 0 ||
    typeof params.pageId !== "string" ||
    params.pageId.length === 0 ||
    typeof params.docGen !== "number" ||
    !Number.isInteger(params.docGen) ||
    params.docGen < 0 ||
    typeof params.expectedOrigin !== "string" ||
    params.expectedOrigin.length === 0 ||
    typeof params.name !== "string" ||
    params.name.length === 0
  ) {
    return null;
  }
  const explicitFrameDocGen =
    typeof params.frameDocGen === "number"
      ? params.frameDocGen
      : extracted.targetFrame?.frameDocGen;
  const frameDocGen =
    typeof explicitFrameDocGen === "number" && Number.isInteger(explicitFrameDocGen)
      ? explicitFrameDocGen
      : params.docGen;
  const frameId =
    typeof params.frameId === "string" ? params.frameId : (extracted.targetFrame?.frameId ?? "");
  const framePath =
    typeof params.framePath === "string"
      ? params.framePath
      : (extracted.targetFrame?.framePath ?? "main");
  const recipientFrameOrigin =
    typeof params.recipientFrameOrigin === "string"
      ? params.recipientFrameOrigin
      : (extracted.targetFrame?.frameOrigin ?? params.expectedOrigin);
  const label = normalizeCaptureLabel(params.label);
  const authShape = typeof params.authShape === "string" ? params.authShape : undefined;

  return JSON.stringify([
    "capture_intent_v2",
    destinationIdentity,
    params.contextId,
    params.pageId,
    params.docGen,
    frameDocGen,
    params.expectedOrigin,
    recipientFrameOrigin,
    frameId,
    framePath,
    typeof params.kind === "string" ? params.kind : "api_key",
    params.name,
    typeof params.fieldName === "string" ? params.fieldName : "api_key",
    typeof params.strategy === "string" ? params.strategy : "element",
    extracted.targetRef,
    ...(Array.isArray(params.apiHosts) && params.apiHosts.length ? [params.apiHosts] : []),
    // Appended only when set so unlabeled captures keep their original fingerprint.
    ...(label !== undefined || authShape !== undefined
      ? [
          {
            ...(label !== undefined ? { label } : {}),
            ...(authShape !== undefined ? { authShape } : {}),
          },
        ]
      : []),
  ]);
}

/**
 * Derive a deterministic provider-side idempotency key bound strictly to the
 * session's capture destination, caller operationId, and canonical capture intent
 * fingerprint. Prevents an existing provider item sharing a raw caller operationId
 * from ever matching a fresh capture with a different destination or intent.
 */
export function deriveProviderCaptureIdempotencyKey(parts: {
  readonly destinationIdentity: string;
  readonly operationId: string;
  readonly paramsFingerprint: string;
}): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "provider_capture_idemp_v1",
        parts.destinationIdentity,
        parts.operationId,
        parts.paramsFingerprint,
      ]),
    )
    .digest("hex")
    .slice(0, 40);
  return `tsq_${digest}`;
}

/** Versioned vNext broker RPC methods exposed to the unprivileged REPL worker. */
export type BrokerRpcMethod =
  | "browser.pages"
  | "browser.currentPage"
  | "browser.newPage"
  | "browser.closePage"
  | "browser.newContext"
  | "browser.identities"
  | "page.navigate"
  | "page.click"
  | "page.type"
  | "page.fillIdentity"
  | "page.select"
  | "page.press"
  | "page.scroll"
  | "page.screenshot"
  | "page.observe"
  | "page.frames"
  | "page.evaluate"
  | "page.frame.evaluate"
  | "page.share"
  | "page.stopShare"
  | "page.shareStatus"
  | "page.dialogs"
  | "page.answerDialog"
  | "vault.list"
  | "vault.cards"
  | "vault.login"
  | "vault.otp"
  | "vault.enrollTotp"
  | "vault.verifyEmail"
  | "vault.pay"
  | "vault.capture"
  | "vault.captureFromPage"
  | "vault.fetch"
  | "vault.grant"
  | "vault.revoke"
  | "vault.reveal";

/** Typed human-handoff status returned when owner action (OS passkey, interactive OAuth/CAPTCHA, live share) is required. */
export interface NeedsOwnerActionStatus {
  readonly status: "needs_owner_action";
  readonly reason: string;
  readonly kind?: string;
  readonly detail?: string;
  readonly frameHost?: string;
  readonly shareUrl?: string;
  readonly receiptId: string;
}

/** Structured per-call receipt emitted for every versioned broker RPC. */
export interface BrokerCallReceipt {
  readonly version: 1;
  readonly callId: string;
  readonly method: BrokerRpcMethod | string;
  readonly status: "ok" | "refused" | "aborted" | "outcome_unknown" | "needs_owner_action";
  readonly code?: string;
  readonly message?: string;
  readonly reason?: string;
  readonly kind?: string;
  readonly detail?: string;
  readonly frameHost?: string;
  readonly shareUrl?: string;
  readonly principal: { readonly agentId: string; readonly clientId: string };
  readonly contextId?: OpaqueContextId;
  readonly pageId?: OpaquePageId;
  readonly docGen?: DocumentGeneration;
  readonly approvalId?: string;
  readonly approvalKind?: "payment" | "credential_fetch" | "credential_mutation" | "card_mutation";
  readonly approvalExpiresAt?: string;
  readonly submitIntentId?: string;
  readonly dispatchCount?: number;
  readonly reconciliationRequired?: boolean;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly outputTruncated?: boolean;
  /** Action-correlated tab lineage emitted on click/navigate receipts. */
  readonly openerPageId?: OpaquePageId | null;
  readonly triggeringActionId?: string;
  readonly openedPages?: readonly TabLineageEntry[];
  readonly closedPages?: readonly TabLineageEntry[];
}

/**
 * The account a call acts as. It is named by the call that spends that
 * account's credentials, never by the connection: the socket lives in a
 * directory only this user can reach, so reaching it already proves the
 * caller is the user, and a machine that is being enrolled has no account yet
 * — enrollment is what mints one. Identity belongs at the point of use.
 */
export interface BrokerAccount {
  accountId: string;
  agentSessionToken: string;
  apiBaseUrl: string;
  machineToken?: string | undefined;
}

/** connect: admit the local MCP process and mint its connection id.
 * Connecting takes nothing: there is no credential to present and no account
 * to name. */
export interface ConnectRequest {
  agentId: string;
  /**
   * Connect-only concern: this connection will only read `status`. It is a
   * read, so it is kept out of the broker's idle accounting — probing on any
   * cadence must not extend how long the shared Chrome stays resident.
   */
  probe?: boolean;
}
/** Additive broker capability flags advertised in `ConnectResult`. */
export interface BrokerCapabilities {
  readonly rpcV1?: boolean;
  /** Supports Milestone 2 multi-profile/ephemeral/background `open` options and `browser.newContext` / `page.share`. */
  readonly multiSessionV1?: boolean;
  /** Supports hardened Option C public `@trusty-squire/mcp/client` SDK primitives (session-bound capture destination, create-only `vault.captureFromPage`, split-box `vault.otp`, restricted observe, action-correlated tab lineage). */
  readonly clientSdkV1?: boolean;
}

export const BROKER_CAPABILITIES: Readonly<BrokerCapabilities> = Object.freeze({
  rpcV1: true,
  multiSessionV1: true,
  clientSdkV1: true,
});

type CapabilityInput = ConnectResult | BrokerCapabilities | undefined;

function brokerCapabilities(input: CapabilityInput): BrokerCapabilities | undefined {
  if (input && ("capabilities" in input || "version" in input)) return input.capabilities;
  return input;
}

export function supportsBrokerRpcV1(input: CapabilityInput): boolean {
  return brokerCapabilities(input)?.rpcV1 === true;
}

export function supportsBrokerMultiSessionV1(input: CapabilityInput): boolean {
  return brokerCapabilities(input)?.multiSessionV1 === true;
}

export function supportsBrokerClientSdkV1(input: CapabilityInput): boolean {
  const capabilities = brokerCapabilities(input);
  return capabilities?.rpcV1 === true && capabilities.clientSdkV1 === true;
}

export interface ConnectResult {
  version: 1;
  clientId: string;
  capabilities?: BrokerCapabilities;
}

/**
 * Normalize and strictly validate optional per-session `allowedCookieOrigins`.
 * Each entry must be a valid `http:` or `https:` origin (no embedded credentials).
 * Returns deduplicated lowercase origin strings (empty array = strip cookies on all origins).
 */
export function normalizeAllowedCookieOrigins(origins: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of origins) {
    if (typeof raw !== "string") {
      throw new Error("allowedCookieOrigins entries must be strings");
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new Error("allowedCookieOrigins entries must be non-empty http(s) origins");
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid allowedCookieOrigins entry: ${JSON.stringify(raw)}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `allowedCookieOrigins entry must use http: or https: scheme: ${JSON.stringify(raw)}`,
      );
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error(
        `allowedCookieOrigins entry must not include credentials: ${JSON.stringify(raw)}`,
      );
    }
    const origin = parsed.origin.toLowerCase();
    if (!seen.has(origin)) {
      seen.add(origin);
      normalized.push(origin);
    }
  }
  return normalized;
}

/** open: start one operator session on the shared browser. */
export interface OpenRequest {
  /** Pin credential delivery to the embedded caller for this session. */
  deliverCredentials?: true;
  serviceUrl: string;
  format?: "compact" | "full";
  proxy?: string;
  /** Optional validated durable profile slug (`personal`, `work`, etc.) resolved under `~/.trusty-squire/profiles/<slug>`. */
  profile?: string;
  /** When true, open a disposable isolated ephemeral `BrowserContext` instead of attaching to the persistent profile context. */
  ephemeral?: boolean;
  /** Optional idle TTL in milliseconds for disposable ephemeral sessions. */
  ephemeralIdleTtlMs?: number;
  /** Launch background Chrome with non-focus-stealing cross-platform flags. */
  background?: boolean;
  /** A direct drive takes its first perception through the drive snapshot. */
  initialObservation?: "drive";
  /** Explicitly identifies a REPL session open (selects Squirewright when enabled without affecting legacy `operate_*` sessions). */
  repl?: boolean;
  /** Immutable capture destination bound exclusively at trusted session open (cannot be overridden by REPL/planner args). */
  captureDestination?: SessionCaptureDestination;
  /** When true, arms the pre-reveal restricted observe fence on the session from startup. */
  restrictedObserve?: boolean;
  /**
   * Optional per-session origin allowlist for outbound `Cookie` headers.
   * Enforced inside the broker via CDP `Fetch` on this session's target family
   * by stripping `Cookie` headers on requests outside these origins while
   * preserving the single physical Chrome profile per broker.
   */
  allowedCookieOrigins?: readonly string[];
  /** This open IS the connect re-auth ceremony, and one thing follows from it:
   * it adopts whatever identity the shared browser is already live under
   * instead of requesting one. Without that, an open carrying no proxy
   * against a proxied Chrome is refused `incompatible_runtime` while other
   * sessions live, or recycles the shared Chrome underneath them when none
   * do. An explicit `proxy` still wins. The ceremony needs no admission
   * carve-out: a start is never Google-gated.
   *
   * Nothing else changes: the ceremony still gets a full operator session
   * (the deferred --force-relogin logout drive rides it) and still counts in
   * the inventory. Ceremony-only by construction: the only sender is the
   * connect ceremony in google-login.ts, and the agent-facing `operate_start`
   * surface has no such field and no forwarder path that could add one.
   *
   * A ceremony open names no account: enrollment CREATES an account rather
   * than acting as one, so it passes through. */
  ceremony?: boolean;
  /** Present only when this open acts as an account (see BrokerAccount). */
  account?: BrokerAccount;
}
export interface OpenResult {
  /**
   * The broker session id. Absent when the broker minted no live session (a
   * `needs_user` hand-back); the observation still carries its own session id.
   */
  sessionId?: string;
  observation: Record<string, unknown>;
}

/** close: finish a session, or end the connection (the lease boundary). */
export interface CloseRequest {
  /** Omitted to end the connection. */
  sessionId?: string;
  /** Present only when this close acts as an account. */
  account?: BrokerAccount;
}
export interface CloseResult {
  closed: boolean;
  result?: unknown;
}

/**
 * Read-only broker availability. The custody/profile fold is defined in
 * docs/browser-broker.md (Busy façade); a live socket alone cannot answer it.
 */
export interface StatusResult {
  busy: boolean;
  /**
   * The refusal code the same condition would produce on `open`. Present only
   * when busy. The client maps code to layer; the wire does not carry a second
   * copy of that mapping to drift from.
   */
  code?: string;
  detail?: string;
  /** The process actually holding the profile, when the profile layer answers. */
  holder?: { pid?: number; host?: string };
}

/** Notifications travel on the originating command's stream, unchanged. */
export interface BrokerNotification {
  message: string;
  data?: Record<string, unknown>;
}
