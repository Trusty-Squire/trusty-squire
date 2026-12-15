import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { composeOperatorSignals, withOperatorRequestContext } from "../request-cancellation.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  type ActionTabLineageDelta,
  type ClickMethod,
  type DocumentGeneration,
  type FrameTarget,
  type LocalCaptchaVisionChallenge,
  type ObserveOptions,
  type OpaqueContextId,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageId,
  type OpaquePageInfo,
  type PageCapture,
  type PageHandle,
  type ReplDriverBackend,
} from "../driver/types.js";
import type { BrokerAuthority, BrokerPrincipal } from "../broker/authority.js";
import type { SessionReapPinKind } from "../broker/custody.js";
import {
  computeCanonicalCaptureFingerprint,
  deriveProviderCaptureIdempotencyKey,
  encodeCaptureDestinationIdentity,
  encodeCaptureNameScopeKey,
  encodeCaptureOpScopeKey,
  type BrokerCallReceipt,
  type BrokerCallerSinkDelivery,
  type BrokerCallerSinkReconcile,
  type BrokerRpcMethod,
  type SessionCaptureDestination,
  type TabLineageEntry,
} from "../broker/protocol.js";
import { storableCredentials } from "../vault/storable-credentials.js";
import { credentialLabelSchema } from "../../tools/credential-label.js";
import { EphemeralIdleReaper, MAX_EPHEMERAL_IDLE_TTL_MS } from "../broker/runtime.js";
import {
  assertFrameTargetBinding,
  assertSameOriginEvaluate,
  type FrameBindingActual,
} from "../broker/ceremony-gate.js";
import type {
  CeremonyJournal,
  CeremonyJournalRecord,
  CeremonyKind,
} from "../broker/ceremony-journal.js";
import {
  isBlockedVaultFetchHostname,
  isBlockedVaultFetchIpv4,
  isBlockedVaultFetchIpv6,
} from "@trusty-squire/skill-schema";
import { captureHostHints } from "../vault/capture-hosts.js";
import { BrokerRefusal } from "../broker/refusal.js";
import {
  GOOGLE_IDENTITY_FIELDS,
  googleIdentityFillOutcome,
  type GoogleProfileLookup,
} from "../google-profile-identity.js";
import {
  verificationSite,
  type GmailVerificationOptions,
  type GmailVerificationReader,
  type GmailVerificationResult,
} from "../gmail-verification.js";
import type { ProfileProviderIdentities } from "../provider-identity.js";
import {
  assertValidVaultSelectors,
  assertVaultProviderId,
  resolveTargetProvider,
  type CallerCaptureSink,
  type VaultProvider,
  type VaultOtpResolution,
  type VaultProviderId,
} from "../vault/types.js";
import {
  containsForbiddenCardToken,
  frameTargetSchema,
  opaqueDriverTargetSchema,
} from "./protocol.js";
import type { HeightenedAuthNotificationInput } from "../../api-client.js";
import { extractGoogleHumanChallenge } from "../google-auth-state.js";
import { detectTier1CaptchaWidgets } from "../driver/squirewright/captcha-tier1.js";

export type { ReplDriverBackend };

export interface VaultEntrySummary {
  readonly id: string;
  readonly provider?: VaultProviderId;
  readonly service: string;
  readonly kind: "login" | "api_key" | "otp" | "note";
  readonly usernameHint?: string;
  readonly origins: readonly string[];
}

export interface VaultCardSummary {
  readonly cardId: string;
  readonly brand: string;
  readonly last4: string;
  readonly expMonth: string;
  readonly expYear: string;
  readonly label?: string;
}

export interface VaultLoginSecret {
  readonly username: string;
  readonly password: string;
}

export interface VaultCardSecret {
  readonly pan: string;
  readonly cvv: string;
  readonly expMonth?: string;
  readonly expYear?: string;
  readonly holder?: string;
}

export interface VaultSignedCheckoutTerms {
  readonly merchant: string;
  readonly origin: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly cardId: string;
  readonly mandateId?: string;
}

export interface VaultApprovalRequest {
  readonly approvalId: string;
  readonly explicitApprovalId?: boolean;
  readonly kind: CeremonyKind;
  readonly provider?: string;
  readonly account?: string;
  readonly principal: BrokerPrincipal;
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen: DocumentGeneration;
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly frameId?: string;
  readonly frameDocGen?: DocumentGeneration;
  readonly detail?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface VaultApprovalDecision {
  readonly approved: boolean;
  readonly pending?: boolean;
  readonly approvalId?: string;
  readonly approvalUrl?: string;
  readonly expiresAt?: string;
  readonly checkoutTerms?: VaultSignedCheckoutTerms;
  readonly code?: string;
  readonly message?: string;
}

/**
 * Broker-side vault provider. Secret resolution and approval authorization run
 * ONLY inside the privileged broker process and never cross the REPL IPC bridge.
 */
export interface ReplVaultProvider {
  assertProviderAvailable?(provider: VaultProviderId): void;
  list(filter?: {
    service?: string;
    origin?: string;
    provider?: string;
    account?: string;
    signal?: AbortSignal;
  }): Promise<VaultEntrySummary[]>;
  cards(): Promise<VaultCardSummary[]>;
  resolveLoginSecret(
    credentialId: string,
    topOrigin: string,
    options?: { provider?: string; account?: string; signal?: AbortSignal },
  ): Promise<VaultLoginSecret | null>;
  resolveOtpSecret(
    sourceId: string | undefined,
    topOrigin: string,
    options?: { provider?: string; account?: string; signal?: AbortSignal },
  ): Promise<VaultOtpResolution>;
  enrollTotp?: VaultProvider["enrollTotp"];
  resolveCardSecret(cardId: string, approvalId: string): Promise<VaultCardSecret | null>;
  requestApproval?(request: VaultApprovalRequest): Promise<VaultApprovalDecision>;
  capture?: VaultProvider["capture"];
  reconcileCapture?(
    operationId: string,
    options?: { provider?: string; account?: string; signal?: AbortSignal },
  ): Promise<{ entryId: string; stored: true; provider?: VaultProviderId } | null>;
  fetch?(params: {
    credentialId: string;
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    provider?: string;
    account?: string;
    signal?: AbortSignal;
  }): Promise<{
    status: number;
    headers?: Record<string, string>;
    body: string;
    truncated?: boolean;
  }>;
  reveal?(params: {
    ref: string;
    field?: string;
    approvalId?: string;
    reason: string;
    provider?: string;
    account?: string;
    signal?: AbortSignal;
  }): Promise<
    | { status: "approval_pending"; approvalId: string; approvalUrl: string; expiresAt?: string }
    | { status: "revealed"; value: string }
    | { status: "denied"; code?: string; message?: string }
  >;
}

export interface ReplLiveShareProvider {
  startShare(params: {
    handle: PageHandle & { readonly docGen: DocumentGeneration };
    reason?: string;
    foreground?: boolean;
    mode?: "watch" | "takeover";
    signal?: AbortSignal;
    onEnded?: () => void;
  }): Promise<{
    url: string;
    expiresAt: string;
    control: "agent" | "human";
    foreground?: {
      tabActivated: boolean;
      focused: boolean;
      mode: "headed" | "headless" | "remote" | "unknown";
    };
  }>;
  stopShare(params?: {
    handle?: PageHandle & { readonly docGen: DocumentGeneration };
  }): Promise<{ stopped: boolean }>;
  /** Synchronously report whether the underlying live share & tunnel are still active. */
  isShareLive?: () => boolean;
  /** Synchronously report current share control owner (`"agent"`, `"human"`, or `null` when inactive). */
  getControlState?: () => "agent" | "human" | null;
}

export interface ReplHumanTakeoverNotifyParams {
  readonly sessionId: string;
  readonly realOrigin: string;
  readonly service: string;
  readonly upstreamTicketUrl: string;
  readonly expiresAt: string;
  readonly quotedReason?: string;
  readonly notifyChannel: "none" | "auto" | "telegram" | "email";
}

export interface ReplHumanTakeoverNotifyResult {
  readonly attemptId: string;
  readonly relayUrl: string;
  readonly coalesced: boolean;
  readonly sent: boolean;
  readonly expiresAt: string;
  readonly waitForCompletion?: (signal?: AbortSignal) => Promise<void>;
}

export interface ReplCoordinatedTakeoverParams {
  readonly sessionId: string;
  readonly realOrigin: string;
  readonly service: string;
  readonly quotedReason?: string;
  readonly notifyChannel: "none" | "auto" | "telegram" | "email";
  /** Present when the target page belongs to an isolated non-default browser context (`browser.newContext`). */
  readonly isolatedContextId?: string;
  readonly startShare: () => Promise<LiveShareStarted>;
}

export interface ReplCoordinatedTakeoverResult {
  readonly ownerSessionId: string;
  readonly share: LiveShareStarted;
  readonly attemptId?: string;
  readonly relayUrl?: string;
  readonly coalesced: boolean;
  readonly sent: boolean;
  readonly ended?: boolean;
  readonly expiresAt: string;
  readonly waitForCompletion: (signal?: AbortSignal) => Promise<void>;
}

export interface ReplBrokerBridgeOptions {
  authority: BrokerAuthority;
  sessionId: string;
  principal: BrokerPrincipal;
  driver: ReplDriverBackend;
  vault: ReplVaultProvider;
  gmail?: { contextId: OpaqueContextId; read: GmailVerificationReader };
  identities?: {
    contextId: OpaqueContextId;
    read: (signal: AbortSignal) => Promise<ProfileProviderIdentities>;
  };
  /** Broker-only Google profile resolver for `page.fillIdentity`. */
  googleProfile?: {
    contextId: OpaqueContextId;
    resolve: (
      request: { readonly account?: string },
      signal: AbortSignal,
    ) => Promise<GoogleProfileLookup>;
  };
  liveShare?: ReplLiveShareProvider;
  /** Optional human/agent share input arbitration hook (reuses `withAgentShareControl`). */
  withAgentAction?: <T>(action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /** Optional API notifier for live Google number-match / tap-to-confirm challenges. */
  notifyHeightenedAuth?: (
    input: HeightenedAuthNotificationInput,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  /** Optional broker-authoritative human takeover relay notifier + coalescer. */
  notifyHumanTakeover?: (
    input: ReplHumanTakeoverNotifyParams,
    signal?: AbortSignal,
  ) => Promise<ReplHumanTakeoverNotifyResult | undefined>;
  /**
   * Pre-share broker takeover coordinator hook: reserves `(account, profile, registrableOrigin)`
   * BEFORE starting a live share so concurrent callers coalesce without opening a duplicate share.
   */
  acquireCoordinatedTakeover?: (
    input: ReplCoordinatedTakeoverParams,
    signal?: AbortSignal,
  ) => Promise<ReplCoordinatedTakeoverResult>;
  /** Optional hook to revoke/complete a coordinated takeover when share stops. */
  onShareStopped?: () => Promise<void> | void;
  onPinSession?: (kind: SessionReapPinKind, pinId?: string) => () => void;
  onTouchSession?: () => void;
  defaultEphemeralIdleTtlMs?: number;
  /** Maximum lifetime in ms for a pending approval pin before an abandoned approval unpins (default 10m). */
  pendingApprovalPinTtlMs?: number;
  journal?: CeremonyJournal;
  getAccountId?: () => string | null;
  /** Immutable session-bound capture destination set ONLY at trusted session open. */
  captureDestination?: SessionCaptureDestination;
  /** True when `captureDestination` was explicitly pinned at session open (locks `vault.capture` provider too). */
  captureDestinationExplicit?: boolean;
  /** Optional trusted in-process capture sink bound at session open when `captureDestination.kind === "caller_sink"`. */
  callerCaptureSink?: CallerCaptureSink;
  /** When true, arms the pre-reveal restricted observe fence from session start. */
  restrictedObserve?: boolean;
}

export const DEFAULT_PENDING_APPROVAL_PIN_TTL_MS = 10 * 60_000;

export interface RpcDispatchResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly receipt: BrokerCallReceipt;
  /** Private wire-only sink delivery stripped before planner/REPL visibility. */
  readonly callerSinkDelivery?: BrokerCallerSinkDelivery;
  /** Private wire-only sink reconciliation envelope stripped before planner/REPL visibility. */
  readonly callerSinkReconcile?: BrokerCallerSinkReconcile;
}

const preRevealFenceSpecSchema = z.union([
  z.boolean(),
  z
    .object({
      operationId: z.string().min(1),
      targetRef: z.string().min(1),
    })
    .strict(),
]);

const pageScopedBase = {
  contextId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),
  docGen: z.number().int().nonnegative().optional(),
};

const navigateSchema = z.object({ ...pageScopedBase, url: z.string().min(1) }).strict();
const clickSchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    method: z.enum(["click", "js_click"]).default("click"),
    /**
     * Arms the pre-reveal restricted observe fence BEFORE clicking. Pass `{ operationId }`
     * (and/or `{ targetRef }`) to authorize ONLY that specific capture to release the fence;
     * bare `true` keeps the fence armed until the fenced document navigates away or closes.
     */
    preRevealFence: preRevealFenceSpecSchema.optional(),
  })
  .strict();
const typeSchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    text: z.string(),
    sealed: z.boolean().optional(),
  })
  .strict();
const fillIdentitySchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    field: z.enum(GOOGLE_IDENTITY_FIELDS),
    /** Caller-supplied value; always wins over the Google profile. */
    value: z.string().min(1).max(500).optional(),
    /** Google account email to read; defaults to the account the signup uses. */
    account: z.string().trim().min(3).max(320).optional(),
    /** Choose the value in a `<select>` instead of typing it. */
    select: z.boolean().optional(),
  })
  .strict();
const selectSchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    optionMatcher: z.string().optional(),
  })
  .strict();
const pressSchema = z.object({ ...pageScopedBase, key: z.string().min(1) }).strict();
const scrollSchema = z
  .object({
    ...pageScopedBase,
    direction: z.enum(["up", "down", "top", "bottom"]),
    target: opaqueDriverTargetSchema.optional(),
  })
  .strict();
const screenshotSchema = z
  .object({
    ...pageScopedBase,
    restricted: z.boolean().optional(),
  })
  .strict();
const observeSchema = z
  .object({
    ...pageScopedBase,
    settlePage: z.boolean().optional(),
    mode: z.enum(["ax", "full"]).optional(),
    restricted: z.boolean().optional(),
    preRevealFence: preRevealFenceSpecSchema.optional(),
    maxFieldBytes: z.number().int().positive().optional(),
    maxTotalBytes: z.number().int().positive().optional(),
    maxElements: z.number().int().positive().optional(),
  })
  .strict();
const framesSchema = z.object({ ...pageScopedBase }).strict();
const dialogsSchema = z.object({ ...pageScopedBase }).strict();
const answerDialogSchema = z
  .object({
    ...pageScopedBase,
    action: z.enum(["accept", "dismiss"]),
    dialogId: z.string().min(1).optional(),
    promptText: z.string().optional(),
  })
  .strict();
const evaluateSchema = z.object({ ...pageScopedBase, expression: z.string().min(1) }).strict();
const frameRefSchema = z
  .object({
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameOrigin: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => v.frameId !== undefined || v.framePath !== undefined, {
    message: "frameId or framePath is required",
  });
const frameEvaluateSchema = z
  .object({
    ...pageScopedBase,
    frame: frameRefSchema,
    expression: z.string().min(1),
  })
  .strict();

const newContextSchema = z
  .object({
    ephemeral: z.boolean().optional(),
    url: z.string().min(1).optional(),
    idleTtlMs: z.number().int().min(1).max(MAX_EPHEMERAL_IDLE_TTL_MS).optional(),
  })
  .strict();

const pageShareSchema = z
  .object({
    ...pageScopedBase,
    reason: z.string().optional(),
    foreground: z.boolean().optional(),
    mode: z.enum(["watch", "takeover"]).optional(),
    notify: z.enum(["none", "auto", "telegram", "email"]).optional(),
    waitForHandback: z.boolean().optional(),
  })
  .strict();

const pageStopShareSchema = z.object({ ...pageScopedBase }).strict();

const vaultListSchema = z
  .object({
    service: z.string().min(1).optional(),
    origin: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
  })
  .strict();

const vaultLoginSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    credentialId: z.string().min(1),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    approvalId: z.string().min(1).optional(),
    submitIntentId: z.string().min(1).optional(),
    fields: z
      .object({
        usernameTarget: opaqueDriverTargetSchema.optional(),
        passwordTarget: opaqueDriverTargetSchema,
        submitTarget: opaqueDriverTargetSchema.optional(),
      })
      .strict(),
  })
  .strict();

const gmailVerificationSchema = z
  .object({
    since: z.number().int().nonnegative().optional(),
    recipient: z.string().max(254).email().regex(/^[\w.+%-]+@[\w.-]+$/).optional(),
  })
  .strict();

const verifyEmailSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    topOrigin: z.string().min(1),
    gmail: gmailVerificationSchema.optional(),
  })
  .strict();

const vaultOtpSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    sourceId: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
    approvalId: z.string().min(1).max(64).optional(),
    reason: z.string().min(1).max(200).optional(),
    gmail: gmailVerificationSchema.optional(),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    target: opaqueDriverTargetSchema.optional(),
    targets: z.array(opaqueDriverTargetSchema).min(1).optional(),
    submitTarget: opaqueDriverTargetSchema.optional(),
  })
  .strict()
  .refine((v) => (v.target !== undefined) !== (v.targets !== undefined), {
    message: "Provide either target or targets[] (not both)",
  })
  .refine(
    (v) =>
      v.gmail === undefined ||
      (v.provider === undefined && v.sourceId === undefined && v.account === undefined),
    { message: "Gmail and vault OTP selectors are mutually exclusive" },
  );

const vaultEnrollTotpSchema = z
  .object({
    sourceId: z.string().min(1).optional(),
    service: z.string().min(1).optional(),
    reference: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    secret: z.string().min(1).max(2048),
    origin: z.string().min(1).max(2048).optional(),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.sourceId !== undefined ||
      v.service !== undefined ||
      v.reference !== undefined ||
      v.name !== undefined ||
      v.origin !== undefined,
    { message: "Specify sourceId, service, reference, name, or origin" },
  );

const vaultPayTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("selector"),
      selector: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("frame"),
      frame: frameTargetSchema,
      selector: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("ref"),
      ref: z.string().min(1),
      frame: frameTargetSchema.optional(),
      framePath: z.string().min(1).optional(),
      frameDocGen: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);

type VaultPayTargetInput = z.infer<typeof vaultPayTargetSchema>;

const vaultPaySchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    approvalId: z.string().min(1),
    cardId: z.string().min(1),
    submitIntentId: z.string().min(1),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    amountCents: z.number().int().nonnegative().optional(),
    currency: z.string().min(3).max(8).optional(),
    merchant: z.string().min(1).optional(),
    fields: z
      .object({
        panTarget: vaultPayTargetSchema,
        cvvTarget: vaultPayTargetSchema,
        expiryTarget: vaultPayTargetSchema.optional(),
        expMonthTarget: vaultPayTargetSchema.optional(),
        expYearTarget: vaultPayTargetSchema.optional(),
        holderTarget: vaultPayTargetSchema.optional(),
        submitTarget: vaultPayTargetSchema,
      })
      .strict()
      .refine(
        (f) =>
          f.expiryTarget === undefined ||
          (f.expMonthTarget === undefined && f.expYearTarget === undefined),
        {
          message:
            "Provide either expiryTarget (combined MM/YY) or expMonthTarget/expYearTarget (separate fields), not both",
        },
      ),
  })
  .strict();

/** Same format `store_credential` accepts for `auth_shape`. */
const captureAuthShapeSchema = z
  .string()
  .max(120)
  .regex(/^(bearer|header:.+|query:.+)$/, "authShape must be bearer|header:<name>|query:<param>");

/** Logins are injected as username/password, never through an egress auth shape. */
function authShapeAllowedForKind(v: {
  readonly kind: string;
  readonly authShape?: string | undefined;
}): boolean {
  return !(v.kind === "login" && v.authShape !== undefined);
}
const AUTH_SHAPE_LOGIN_ERROR = {
  message: 'authShape is not allowed with kind "login"',
  path: ["authShape"],
};

const vaultCaptureSchema = z
  .object({
    apiHosts: z.array(z.string()).max(10).optional(),
    name: z.string().min(1),
    origin: z.string().min(1),
    kind: z.enum(["login", "api_key", "note"]).default("note"),
    fields: z.record(z.string()).optional(),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
    label: credentialLabelSchema.optional(),
    authShape: captureAuthShapeSchema.optional(),
  })
  .strict()
  .refine(authShapeAllowedForKind, AUTH_SHAPE_LOGIN_ERROR);

const vaultCaptureFromPageSchema = z
  .object({
    apiHosts: z.array(z.string()).max(10).optional(),
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    expectedOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    target: opaqueDriverTargetSchema.optional(),
    elementRef: z.string().min(1).optional(),
    strategy: z.enum(["element", "copy_click"]).default("element"),
    name: z.string().min(1),
    label: credentialLabelSchema.optional(),
    kind: z.enum(["api_key", "login", "note"]).default("api_key"),
    fieldName: z.string().min(1).default("api_key"),
    authShape: captureAuthShapeSchema.optional(),
    operationId: z.string().min(1),
  })
  .strict()
  .refine((v) => (v.target !== undefined) !== (v.elementRef !== undefined), {
    message: "Provide exactly one of target or elementRef (not both)",
  })
  .refine(authShapeAllowedForKind, AUTH_SHAPE_LOGIN_ERROR);

const FORBIDDEN_CAPTURE_DESTINATION_KEYS = new Set([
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
]);

const vaultCaptureConfirmSchema = z
  .object({
    confirmOperationId: z.string().min(1),
    confirmToken: z.string().min(1),
    stored: z.boolean(),
    entryId: z.string().min(1).optional(),
    outcome: z.enum(["committed", "ambiguous", "failed"]).optional(),
    paramsFingerprint: z.string().min(1).optional(),
  })
  .strict();

const CALLBACK_PATH_PATTERN =
  /(?:^|\/)(?:callback|oauth|oauth2|auth|sso|signin|sign-in|login|log-in|verify|confirm|magic|redirect|exchange|token)(?:\/|$)/i;
const SENSITIVE_QUERY_KEY_PATTERN =
  /(?:^|_|-)(?:code|state|token|access_token|id_token|refresh_token|secret|key|auth|session|ticket|sig|signature|nonce|verifier|jwt|assertion|saml|samlresponse|oauth_token|oauth_verifier)(?:$|_|-)/i;

function fragmentContainsSensitiveToken(rawHash: string): boolean {
  const fragment = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (!fragment.includes("=")) return false;
  const params = new URLSearchParams(fragment);
  for (const key of params.keys()) {
    if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Scrub OAuth callback query strings and token-bearing fragments from
 * planner-visible URLs while preserving benign query parameters on ordinary
 * pages/popups and ordinary SPA hash routes (e.g. `#/settings`).
 */
export function scrubPlannerVisibleUrl(rawUrl: string, forceStripQueryAndFragment = false): string {
  if (!rawUrl || rawUrl === "about:blank") return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return rawUrl;
  }
  const hasFragment = parsed.hash.length > 0;
  const hasQuery = parsed.search.length > 0;
  if (!hasFragment && !hasQuery) return rawUrl;

  if (forceStripQueryAndFragment || CALLBACK_PATH_PATTERN.test(parsed.pathname)) {
    return `${parsed.origin}${parsed.pathname}`;
  }

  let stripQuery = false;
  if (hasQuery) {
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
        stripQuery = true;
        break;
      }
    }
  }
  const stripFragment = hasFragment && fragmentContainsSensitiveToken(parsed.hash);
  if (!stripQuery && !stripFragment) {
    return rawUrl;
  }
  return `${parsed.origin}${parsed.pathname}${stripQuery ? "" : parsed.search}${stripFragment ? "" : parsed.hash}`;
}

function scrubCaptchaTarget(target: OpaqueDriverTarget): OpaqueDriverTarget {
  if (target.kind === "frame") {
    return { ...target, frame: { ...target.frame, frameUrl: scrubPlannerVisibleUrl(target.frame.frameUrl, true) } };
  }
  return target;
}

/**
 * Planner-visible copy of a cropped CAPTCHA challenge: frame URLs lose their
 * query/fragment (which can carry site keys and session tokens).
 */
export function scrubCaptchaVisionChallenge(
  challenge: LocalCaptchaVisionChallenge,
): LocalCaptchaVisionChallenge {
  return {
    ...challenge,
    frameUrl: scrubPlannerVisibleUrl(challenge.frameUrl, true),
    tiles: challenge.tiles.map((t) => ({ ...t, target: scrubCaptchaTarget(t.target) })),
    ...(challenge.textInput !== undefined
      ? { textInput: { ...challenge.textInput, target: scrubCaptchaTarget(challenge.textInput.target) } }
      : {}),
    ...(challenge.verify !== undefined
      ? { verify: { ...challenge.verify, target: scrubCaptchaTarget(challenge.verify.target) } }
      : {}),
  };
}

function scrubLineageEntry(entry: TabLineageEntry): TabLineageEntry {
  return {
    ...entry,
    url: scrubPlannerVisibleUrl(entry.url),
  };
}

function assertNoCaptureDestinationOverride(
  rawParams: Record<string, unknown>,
  rejectProviderAccount: boolean,
): void {
  for (const key of Object.keys(rawParams)) {
    if (FORBIDDEN_CAPTURE_DESTINATION_KEYS.has(key)) {
      throw new BrokerRefusal(
        "destination_override_rejected",
        `Capture destination cannot be overridden via RPC argument "${key}"; destination is immutably bound at session open`,
      );
    }
    if (rejectProviderAccount && (key === "provider" || key === "account")) {
      throw new BrokerRefusal(
        "destination_override_rejected",
        `Capture destination "${key}" cannot be overridden on vault.captureFromPage; destination is immutably bound at session open`,
      );
    }
  }
}

const DEFAULT_AX_MAX_TOTAL_BYTES_RPC = 64 * 1024;

const RESTRICTED_ENUMERATED_TAGS = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "summary",
  "code",
  "pre",
  "output",
  "form",
  "div",
  "span",
  "label",
  "iframe",
  "body",
  "html",
  "main",
  "section",
  "article",
  "nav",
  "header",
  "footer",
  "dialog",
  "#document",
]);
const RESTRICTED_ENUMERATED_INPUT_TYPES = new Set([
  "text",
  "password",
  "email",
  "number",
  "tel",
  "url",
  "search",
  "checkbox",
  "radio",
  "submit",
  "button",
  "reset",
  "hidden",
  "file",
  "date",
  "time",
  "textarea",
  "select",
]);
const RESTRICTED_ENUMERATED_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
  "code",
  "status",
  "alert",
  "region",
  "dialog",
  "form",
  "main",
  "navigation",
  "document",
  "rootwebarea",
  "generic",
]);
const RESTRICTED_ENUMERATED_AUTOCOMPLETE = new Set([
  "on",
  "off",
  "username",
  "current-password",
  "new-password",
  "one-time-code",
  "email",
  "name",
  "tel",
  "organization",
  "street-address",
  "postal-code",
  "country",
  "cc-number",
  "cc-exp",
  "cc-csc",
]);

function allowlistRestrictedEnum(
  raw: string | null | undefined,
  allowed: ReadonlySet<string>,
): string | null {
  if (raw === null || raw === undefined) return null;
  const lowered = raw.trim().toLowerCase();
  return allowed.has(lowered) ? lowered : null;
}

const RESTRICTED_OMISSION_KINDS = new Set<PageCapture["omissions"][number]["kind"]>([
  "frame_binding_failed",
  "frame_accessibility_failed",
  "frame_attach_failed",
  "listener_scan_truncated",
  "listener_scan_failed",
]);

function safeRestrictedOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  if (raw === "null") return "null";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Reject non-origin strings unconditionally.
  }
  return undefined;
}

/**
 * Construct a restricted observation strictly from an explicit broker-boundary
 * allowlist (zero object spreads from raw driver captures, zero `dynamics`,
 * zero page-authored strings or frame/shadow custom tag names).
 */
function stripRestrictedCapture(capture: PageCapture): PageCapture {
  const safeRoot: PageCapture["root"] = {
    id: "0",
    nodeType: 9,
    nodeName: "#document",
    value: "",
    attributes: {},
    visible: Boolean(capture.root?.visible),
    snapshot: false,
    bounds: null,
    cursor: null,
    paintOrder: null,
    computedStyles: null,
    scrollable: Boolean(capture.root?.scrollable),
    showScroll: false,
    scrollText: "",
    clickListener: false,
    axRole: "RootWebArea",
    axProperties: [],
    axChildIds: null,
    shadowType: null,
    hiddenElements: [],
    hiddenContent: false,
    children: [],
    contentDocument: null,
  };

  const elements: PageCapture["elements"] = (capture.elements ?? []).map((el, idx) => {
    const safeTag = allowlistRestrictedEnum(el.tag, RESTRICTED_ENUMERATED_TAGS) ?? "element";
    const safeFrameOrigin = safeRestrictedOrigin(el.frameOrigin ?? el.frameUrl);
    const safeFramePath =
      typeof el.framePath === "string" && /^(?:main|\d+(?:\/\d+)*)$/.test(el.framePath)
        ? el.framePath
        : undefined;
    const safeObsId =
      typeof el.observationIdentity === "string" &&
      /^(?:[a-z]:)?\d+(?::\d+)*$/i.test(el.observationIdentity)
        ? el.observationIdentity
        : undefined;
    const safeRef = typeof el.ref === "string" && el.ref.length > 0 ? el.ref : undefined;

    const out: PageCapture["elements"][number] = {
      ...(safeObsId !== undefined ? { observationIdentity: safeObsId } : {}),
      ...(safeRef !== undefined ? { ref: safeRef } : {}),
      index: typeof el.index === "number" && Number.isFinite(el.index) ? el.index : idx,
      tag: safeTag,
      type: allowlistRestrictedEnum(el.type, RESTRICTED_ENUMERATED_INPUT_TYPES),
      inputType: allowlistRestrictedEnum(el.inputType, RESTRICTED_ENUMERATED_INPUT_TYPES),
      id: null,
      name: null,
      placeholder: null,
      ariaLabel: null,
      role: allowlistRestrictedEnum(el.role, RESTRICTED_ENUMERATED_ROLES),
      labelText: null,
      visibleText: null,
      selector: safeTag,
      visible: Boolean(el.visible),
      inViewport: Boolean(el.inViewport),
      inConsentWidget: Boolean(el.inConsentWidget),
      href: null,
      title: null,
      testId: null,
      autocomplete: allowlistRestrictedEnum(el.autocomplete, RESTRICTED_ENUMERATED_AUTOCOMPLETE),
      value: null,
      selectOptions: null,
      selectedOptionText: null,
      ...(typeof el.disabled === "boolean" ? { disabled: el.disabled } : {}),
      ...(typeof el.required === "boolean" ? { required: el.required } : {}),
      ...(typeof el.invalid === "boolean" ? { invalid: el.invalid } : {}),
      ...(safeFramePath !== undefined ? { framePath: safeFramePath } : {}),
      ...(safeFrameOrigin !== undefined
        ? { frameOrigin: safeFrameOrigin, frameUrl: safeFrameOrigin }
        : {}),
    };
    return out;
  });

  const nodeElements = new Map(elements.map((el) => [el.observationIdentity ?? String(el.index), el]));
  const omissions: PageCapture["omissions"] = [];
  for (const o of capture.omissions ?? []) {
    if (!RESTRICTED_OMISSION_KINDS.has(o.kind)) continue;
    const safeFramePath =
      typeof o.framePath === "string" && /^(?:main|\d+(?:\/\d+)*)$/.test(o.framePath)
        ? o.framePath
        : null;
    omissions.push({
      kind: o.kind,
      framePath: safeFramePath,
      url: safeRestrictedOrigin(o.url) ?? "",
    });
  }

  return {
    root: safeRoot,
    elements,
    nodeElements,
    moreAbove: Boolean(capture.moreAbove),
    moreBelow: Boolean(capture.moreBelow),
    dynamics: "",
    omissions,
    headings: [],
    notices: [],
    truncated: capture.truncated === true,
    restricted: true,
  };
}

const SECRET_PLACEHOLDER_IN_URL = /\$\{SECRET(?:_JSON|_BASIC)?(?:\.[^}]+)?\}/i;

export function isBlockedIpv4(ip: string): boolean {
  return isBlockedVaultFetchIpv4(ip);
}

export function isBlockedIpv6(rawIp: string): boolean {
  return isBlockedVaultFetchIpv6(rawIp);
}

/**
 * Broker-edge SSRF & transport guard for `vault.fetch`:
 * requires HTTPS, rejects secret placeholders and userinfo in the URL, and
 * refuses localhost, internal suffixes, and private/loopback/link-local/metadata IPs.
 */
export function assertSafeVaultFetchUrl(rawUrl: string): URL {
  if (SECRET_PLACEHOLDER_IN_URL.test(rawUrl)) {
    throw new BrokerRefusal("secret_in_url", "Secret placeholders are not allowed in vault.fetch URLs");
  }
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    // Keep rawUrl if not valid percent-encoding; URL parser validates syntax below.
  }
  if (SECRET_PLACEHOLDER_IN_URL.test(decoded)) {
    throw new BrokerRefusal("secret_in_url", "Secret placeholders are not allowed in vault.fetch URLs");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BrokerRefusal("invalid_url", `Invalid vault.fetch URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new BrokerRefusal(
      "not_https",
      `vault.fetch requires an https:// URL (got ${parsed.protocol})`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new BrokerRefusal("invalid_url", "vault.fetch URLs must not contain embedded credentials");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host.length === 0) {
    throw new BrokerRefusal("invalid_url", "vault.fetch URL must include a hostname");
  }
  if (isBlockedVaultFetchHostname(host)) {
    throw new BrokerRefusal(
      "blocked_address",
      `vault.fetch refuses private or local target host: ${host}`,
    );
  }
  const ipKind = isIP(host);
  if (ipKind === 4 && isBlockedIpv4(host)) {
    throw new BrokerRefusal(
      "blocked_address",
      `vault.fetch refuses private, loopback, or metadata IPv4 address: ${host}`,
    );
  }
  if (ipKind === 6 && isBlockedIpv6(host)) {
    throw new BrokerRefusal(
      "blocked_address",
      `vault.fetch refuses private, loopback, or link-local IPv6 address: ${host}`,
    );
  }
  return parsed;
}

const vaultFetchSchema = z
  .object({
    credentialId: z.string().min(1),
    url: z.string().url(),
    method: z
      .string()
      .trim()
      .min(1)
      .max(16)
      .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/)
      .transform((m) => m.toUpperCase())
      .optional(),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
  })
  .strict();

const vaultGrantSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    approvalId: z.string().min(1).optional(),
    kind: z.enum(["payment", "login", "otp", "submit"]),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
    frameId: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    detail: z.record(z.unknown()).optional(),
  })
  .strict();

const vaultRevokeSchema = z
  .object({
    approvalId: z.string().min(1),
    reason: z.string().min(1).optional(),
  })
  .strict();

const vaultRevealSchema = z
  .object({
    ref: z.string().min(1).optional(),
    credentialId: z.string().min(1).optional(),
    field: z.string().min(1).optional(),
    approvalId: z.string().min(1).optional(),
    reason: z.string().min(1),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => v.ref !== undefined || v.credentialId !== undefined, {
    message: "ref is required",
  });

function normalizeTarget(raw: z.infer<typeof opaqueDriverTargetSchema>): OpaqueDriverTarget {
  if (raw.kind === "selector") return { kind: "selector", selector: raw.selector };
  if (raw.kind === "frame") {
    const frame: FrameTarget = {
      ...(raw.frame.frameId !== undefined ? { frameId: raw.frame.frameId } : {}),
      framePath: raw.frame.framePath,
      frameOrigin: raw.frame.frameOrigin,
      frameUrl: raw.frame.frameUrl,
      ...(raw.frame.frameDocGen !== undefined
        ? { frameDocGen: asDocumentGeneration(raw.frame.frameDocGen) }
        : {}),
    };
    return { kind: "frame", frame, selector: raw.selector };
  }
  const ref = asOpaqueTargetRef(raw.ref);
  if (raw.frame !== undefined) {
    const frame: FrameTarget = {
      ...(raw.frame.frameId !== undefined ? { frameId: raw.frame.frameId } : {}),
      framePath: raw.frame.framePath,
      frameOrigin: raw.frame.frameOrigin,
      frameUrl: raw.frame.frameUrl,
      ...(raw.frame.frameDocGen !== undefined
        ? { frameDocGen: asDocumentGeneration(raw.frame.frameDocGen) }
        : {}),
    };
    return { kind: "ref", ref, frame };
  }
  return { kind: "ref", ref };
}

interface PinnedRecipientSpec {
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly framePath: string;
  readonly frameDocGen: DocumentGeneration;
  readonly isMainFrame: boolean;
  frameId?: string;
}

function assertFrameMatchesRecipient(
  label: string,
  frame: FrameTarget | undefined,
  recipient: PinnedRecipientSpec,
): void {
  if (recipient.isMainFrame) {
    if (frame === undefined) return;
    if (
      frame.framePath !== "main" ||
      frame.frameOrigin !== recipient.recipientFrameOrigin ||
      (frame.frameDocGen !== undefined && frame.frameDocGen !== recipient.frameDocGen) ||
      (recipient.frameId !== undefined &&
        frame.frameId !== undefined &&
        frame.frameId !== recipient.frameId)
    ) {
      throw new BrokerRefusal(
        "target_binding_mismatch",
        `Field target ${label} does not match pinned main-frame recipient (${recipient.recipientFrameOrigin})`,
      );
    }
    return;
  }

  if (frame === undefined) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} must target pinned child frame ${recipient.framePath} (${recipient.recipientFrameOrigin}), not main document`,
    );
  }
  if (frame.framePath !== recipient.framePath) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} framePath (${frame.framePath}) does not match pinned recipient (${recipient.framePath})`,
    );
  }
  if (frame.frameOrigin !== recipient.recipientFrameOrigin) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameOrigin (${frame.frameOrigin}) does not match pinned recipient (${recipient.recipientFrameOrigin})`,
    );
  }
  let urlOrigin = "";
  try {
    urlOrigin = new URL(frame.frameUrl).origin;
  } catch {
    urlOrigin = "";
  }
  if (urlOrigin !== recipient.recipientFrameOrigin) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameUrl origin (${urlOrigin}) does not match pinned recipient (${recipient.recipientFrameOrigin})`,
    );
  }
  if (frame.frameDocGen === undefined || frame.frameDocGen !== recipient.frameDocGen) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameDocGen (${String(frame.frameDocGen)}) must match pinned recipient frameDocGen (${String(recipient.frameDocGen)})`,
    );
  }
  if (
    recipient.frameId !== undefined &&
    frame.frameId !== undefined &&
    frame.frameId !== recipient.frameId
  ) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameId (${frame.frameId}) does not match pinned recipient frameId (${recipient.frameId})`,
    );
  }
}

/**
 * Validate both the caller-supplied target AND any stored frame behind an
 * opaque `{ kind: "ref", ref }` target against the pinned recipient.
 */
async function validateAndUnwrapTarget(
  driver: ReplDriverBackend,
  handle: PageHandle,
  label: string,
  target: OpaqueDriverTarget,
  recipient: PinnedRecipientSpec,
): Promise<OpaqueDriverTarget> {
  if (target.kind === "selector") {
    assertFrameMatchesRecipient(label, undefined, recipient);
    return target;
  }
  if (target.kind === "frame") {
    assertFrameMatchesRecipient(label, target.frame, recipient);
    return target;
  }
  // Opaque ref: validate caller-supplied frame (if any) AND the stored frame behind the ref!
  if (target.frame !== undefined) {
    assertFrameMatchesRecipient(label, target.frame, recipient);
  }
  if (driver.resolveTargetRefInfo === undefined) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Driver does not support verifying opaque ref target ${label} for secret writes`,
    );
  }
  const stored = await driver.resolveTargetRefInfo(handle, target.ref);
  if (stored === null) {
    throw new BrokerRefusal("target_stale", `Opaque ref target ${label} is unknown or stale`);
  }
  if (stored.stale === true) {
    throw new BrokerRefusal(
      "target_stale",
      `Opaque ref target ${label} is stale: DOM node was replaced or detached`,
    );
  }
  assertFrameMatchesRecipient(label, stored.frame, recipient);
  if (stored.preserveRef === true) {
    return stored.frame !== undefined
      ? { kind: "ref", ref: target.ref, frame: stored.frame }
      : { kind: "ref", ref: target.ref };
  }
  if (stored.frame !== undefined) {
    return { kind: "frame", frame: stored.frame, selector: stored.selector };
  }
  return { kind: "selector", selector: stored.selector };
}

interface ValidatedPaymentTarget {
  readonly target: OpaqueDriverTarget;
  readonly recipient: PinnedRecipientSpec;
}

function assertFrameUrlMatchesOrigin(
  label: string,
  frameUrl: string,
  expectedOrigin: string,
): void {
  let urlOrigin = "";
  try {
    urlOrigin = new URL(frameUrl).origin;
  } catch {
    urlOrigin = "";
  }
  if (urlOrigin !== expectedOrigin) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameUrl origin (${urlOrigin}) does not match pinned recipient (${expectedOrigin})`,
    );
  }
}

function formatCombinedExpiry(expMonth: string, expYear: string): string {
  const monthDigits = expMonth.trim().replace(/\D/g, "");
  const yearDigits = expYear.trim().replace(/\D/g, "");
  const mm = monthDigits.padStart(2, "0").slice(-2);
  const yy = yearDigits.length >= 2 ? yearDigits.slice(-2) : yearDigits.padStart(2, "0");
  return `${mm}/${yy}`;
}

function pinTargetToLiveFrame(
  target: OpaqueDriverTarget,
  liveFrame: OpaqueFrameInfo | null,
  recipient: PinnedRecipientSpec,
): OpaqueDriverTarget {
  if (recipient.isMainFrame) {
    if (target.kind === "selector") return target;
    if (target.kind === "ref") return { kind: "ref", ref: target.ref };
    return { kind: "selector", selector: target.selector };
  }
  if (liveFrame === null) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Pinned recipient frame ${recipient.framePath} is detached or missing`,
    );
  }
  if (recipient.frameId !== undefined && liveFrame.frameId !== recipient.frameId) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Recipient frame replaced: expected frameId=${recipient.frameId}, live=${liveFrame.frameId}`,
    );
  }
  const pinnedFrame: FrameTarget = {
    frameId: liveFrame.frameId,
    framePath: liveFrame.framePath,
    frameOrigin: liveFrame.frameOrigin,
    frameUrl: liveFrame.frameUrl,
    frameDocGen: liveFrame.frameDocGen,
  };
  if (target.kind === "ref") {
    return { kind: "ref", ref: target.ref, frame: pinnedFrame };
  }
  if (target.kind === "frame") {
    return { kind: "frame", frame: pinnedFrame, selector: target.selector };
  }
  throw new BrokerRefusal(
    "target_binding_mismatch",
    "Child-frame secret target must not be a bare main-frame selector",
  );
}

function journalRecordToCallReceipt(
  record: CeremonyJournalRecord,
  method: BrokerRpcMethod,
): BrokerCallReceipt {
  return {
    version: 1,
    callId: `wal_${record.approvalId}`,
    method,
    status: record.status === "outcome_unknown" ? "outcome_unknown" : "refused",
    code: record.status === "outcome_unknown" ? "outcome_unknown" : record.status,
    message:
      record.receipt.reason ??
      `Approval ${record.approvalId} is ${record.status} (dispatchCount=${record.dispatchCount})`,
    principal: { ...record.principal },
    contextId: record.contextId,
    pageId: record.pageId,
    docGen: record.docGen,
    approvalId: record.approvalId,
    ...(record.submitIntentId !== null ? { submitIntentId: record.submitIntentId } : {}),
    dispatchCount: record.dispatchCount,
    reconciliationRequired: record.receipt.reconciliationRequired,
    startedAt: record.createdAt,
    finishedAt: record.updatedAt,
  };
}

type LiveShareStarted = Awaited<ReturnType<ReplLiveShareProvider["startShare"]>>;

/** Owner-facing service name for a captcha notification: the page's hostname. */
function captchaServiceName(pageUrl: string): string {
  try {
    const host = new URL(pageUrl).hostname.replace(/^www\./, "");
    if (host.length > 0 && host.length <= 120) return host;
  } catch {
    // Fall through to the generic label.
  }
  return "a sign-up";
}

/** Extract only the lowercase hostname from a URL for scrubbed diagnostic logging. */
function scrubHostFromUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || rawUrl.length === 0) return undefined;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host.length > 0 ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Privileged broker-side RPC dispatcher for an unprivileged REPL worker.
 */
export class ReplBrokerBridge {
  private readonly authority: BrokerAuthority;
  private readonly sessionId: string;
  private principal: BrokerPrincipal;
  private readonly driver: ReplDriverBackend;
  private readonly vault: ReplVaultProvider;
  private readonly gmail: ReplBrokerBridgeOptions["gmail"];
  private readonly identities: ReplBrokerBridgeOptions["identities"];
  private readonly googleProfile: ReplBrokerBridgeOptions["googleProfile"];
  private readonly liveShare?: ReplLiveShareProvider;
  private readonly withAgentAction?: <T>(
    action: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  private readonly notifyHeightenedAuth?: (
    input: HeightenedAuthNotificationInput,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  private readonly notifyHumanTakeover?: (
    input: ReplHumanTakeoverNotifyParams,
    signal?: AbortSignal,
  ) => Promise<ReplHumanTakeoverNotifyResult | undefined>;
  private readonly acquireCoordinatedTakeover?: (
    input: ReplCoordinatedTakeoverParams,
    signal?: AbortSignal,
  ) => Promise<ReplCoordinatedTakeoverResult>;
  private readonly onShareStopped?: () => Promise<void> | void;
  private humanControlEpoch = 0;
  private atomicVaultOps = new Set<Promise<unknown>>();
  private readonly notifiedGoogleChallenges = new Set<string>();
  /** Per page document: the share links (or "" for a linkless alert) already sent. */
  private readonly notifiedCaptchaOwnerActions = new Map<string, Set<string>>();
  private readonly observeCaptchaEscalations = new Set<string>();
  private readonly onPinSession?: (kind: SessionReapPinKind, pinId?: string) => () => void;
  private readonly onTouchSession?: () => void;
  private readonly defaultEphemeralIdleTtlMs?: number;
  private readonly pendingApprovalPinTtlMs: number;
  private readonly journal?: CeremonyJournal;
  private readonly getAccountIdFn: () => string | null;
  private readonly captureDestination: SessionCaptureDestination;
  private readonly captureDestinationExplicit: boolean;
  private readonly callerCaptureSink?: CallerCaptureSink;
  private readonly sessionRestrictedObserve: boolean;
  private preRevealFenceEpochSeq = 0;
  private readonly activeRevealFences = new Map<
    number,
    {
      readonly epoch: number;
      pageId: OpaquePageId;
      docGen: DocumentGeneration;
      auth: {
        readonly operationId: string;
        readonly targetRef: string;
        readonly targetNodeIdentity?: string;
      } | null;
    }
  >();
  private maybeNotifyGoogleChallenge(
    url: string,
    title: string | undefined,
    capture: unknown,
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    signal?: AbortSignal,
  ): void {
    if (this.notifyHeightenedAuth === undefined) return;
    const bodyText = extractObservedChallengeText(capture, title);
    const now = new Date();
    const documentId = `${handle.pageId}:${handle.docGen}`;
    const challenge = extractGoogleHumanChallenge({
      attemptId: this.sessionId || "session",
      challengeRevision: documentId,
      documentId,
      url,
      bodyText,
      observedAt: now,
      expiresAt: new Date(now.getTime() + 120_000),
    });
    if (challenge === null) return;
    const revision = `${documentId}:${challenge.kind}:${challenge.number ?? "confirm"}`;
    const dedupeKey = `${challenge.attempt_id}:${revision}`;
    if (this.notifiedGoogleChallenges.has(dedupeKey)) return;
    this.notifiedGoogleChallenges.add(dedupeKey);
    if (this.notifiedGoogleChallenges.size > 200) {
      const oldest = this.notifiedGoogleChallenges.values().next().value as string | undefined;
      if (oldest !== undefined) this.notifiedGoogleChallenges.delete(oldest);
    }
    const service = resolveGoogleChallengeService(url, title);
    void this.notifyHeightenedAuth(
      {
        service,
        attempt_id: challenge.attempt_id,
        challenge_revision: revision,
        digit: challenge.number,
        prompt_kind: challenge.kind === "number_match" ? "number_match" : "tap_confirm",
        observed_at: challenge.observed_at,
        expires_at: challenge.expires_at,
        window_seconds: 120,
      },
      signal,
    ).catch(() => {
      // Allow retry on next observation if notification transport failed.
      this.notifiedGoogleChallenges.delete(dedupeKey);
    });
  }

  /**
   * Start (or reuse) the live browser share for `handle`. Pins the session for
   * the share's lifetime and rolls back if a ceremony starts or the call is
   * cancelled during startup. Shared by `page.share` and captcha escalation.
   */
  private async startLiveShareForPage(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    opts: {
      readonly pinId: string;
      readonly reason?: string;
      readonly foreground?: boolean;
      readonly mode?: "watch" | "takeover";
      readonly epochBefore: number;
      readonly signal: AbortSignal;
    },
  ): Promise<LiveShareStarted> {
    const liveShare = this.liveShare;
    if (liveShare === undefined) {
      throw new BrokerRefusal(
        "live_share_unavailable",
        "Live browser share is not configured on this broker session",
      );
    }
    const { pinId: sharePinId, signal, epochBefore } = opts;
    // Pin BEFORE tunnel/share startup so idle reaping cannot close an
    // ephemeral session or context while startup is in progress.
    const unpinShare = this.pinAll("share", handle.contextId, sharePinId);
    this.activeSharePins.set(sharePinId, unpinShare);

    let endedExternally = false;
    let rolledBack = false;
    const rollbackShare = async (): Promise<void> => {
      if (rolledBack) return;
      rolledBack = true;
      this.releaseSharePin(sharePinId);
      await liveShare.stopShare({ handle }).catch(() => undefined);
      await Promise.resolve(this.onShareStopped?.()).catch(() => undefined);
    };

    try {
      const startPromise = liveShare.startShare({
        handle,
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        ...(opts.foreground === true ? { foreground: true } : {}),
        ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
        signal,
        onEnded: () => {
          endedExternally = true;
          this.releaseSharePin(sharePinId);
          void Promise.resolve(this.onShareStopped?.()).catch(() => undefined);
        },
      });
      const shared = await new Promise<LiveShareStarted>((resolveShare, rejectShare) => {
        const onAbort = (): void => {
          // Release the pin immediately and roll back the share both
          // now and if `startPromise` resolves after cancellation.
          void rollbackShare();
          void startPromise.then(
            () => liveShare.stopShare({ handle }).catch(() => undefined),
            () => undefined,
          );
          const reason = signal.reason;
          rejectShare(
            reason instanceof BrokerRefusal
              ? reason
              : new BrokerRefusal("cancelled", "page.share cancelled during startup"),
          );
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        startPromise.then(
          (res) => {
            signal.removeEventListener("abort", onAbort);
            resolveShare(res);
          },
          (err: unknown) => {
            signal.removeEventListener("abort", onAbort);
            rejectShare(err);
          },
        );
      });

      if (
        signal.aborted ||
        this.closed ||
        this.authority.ceremonyGate.isCeremonyActive() ||
        this.authority.ceremonyGate.ceremonyEpoch !== epochBefore
      ) {
        await rollbackShare();
        this.authority.ceremonyGate.assertCeremonyEpochUnchanged(epochBefore, "page.share");
        this.assertNotFenced(signal);
      }
      if (endedExternally) {
        this.releaseSharePin(sharePinId);
        throw new BrokerRefusal("live_share_ended", "Live share ended before startup completed");
      }
      // Keep exactly one pin per live share. A provider that reused the
      // current share never calls this call's onEnded, so drop the new pin and
      // keep the share's original one; a replacement share retires the old pin.
      const previous = this.currentShare;
      if (
        previous !== undefined &&
        previous.pinId !== sharePinId &&
        this.activeSharePins.has(previous.pinId)
      ) {
        if (previous.url === shared.url) {
          this.releaseSharePin(sharePinId);
          this.shareActive = true;
          return shared;
        }
        this.releaseSharePin(previous.pinId);
      }
      this.currentShare = { pinId: sharePinId, url: shared.url };
      this.shareActive = true;
      return shared;
    } catch (error) {
      this.releaseSharePin(sharePinId);
      throw error;
    }
  }

  /**
   * Hand a captcha that local tier-1 handling gave up on to the owner through
   * the same escalation path as other human asks: start (or reuse) the live
   * browser share for the page, then notify the owner over Telegram/email via
   * `notifyHeightenedAuth` with the share link. The caller surfaces the
   * returned `shareUrl` to the operator agent in its `needs_owner_action`
   * result and receipt. The session stays open on the page, so the agent
   * continues once the person clears the check.
   *
   * No share is started while a restricted/pre-reveal fence is active (the
   * page may show revealed secrets) or during a ceremony; the owner is still
   * notified, without a link. Notifications are deduped per page document.
   */
  async escalateCaptchaOwnerAction(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    captcha: {
      readonly kind: string;
      readonly reason: string;
      readonly pageUrl: string;
      readonly detail?: string;
      readonly frameUrl?: string;
      readonly attempts?: number;
    },
    signal: AbortSignal,
  ): Promise<{ shareUrl?: string; expiresAt?: string; relayUrl?: string; attemptId?: string }> {
    const scrubbedDetail =
      captcha.detail !== undefined
        ? this.authority.ceremonyGate.scrubValue(captcha.detail)
        : undefined;
    const frameHost = scrubHostFromUrl(captcha.frameUrl);
    const pageHost = scrubHostFromUrl(captcha.pageUrl);
    process.stderr.write(
      `[browser-broker] captcha escalate session=${this.sessionId} kind=${captcha.kind} reason=${captcha.reason}` +
        (scrubbedDetail !== undefined ? ` detail=${scrubbedDetail}` : "") +
        (captcha.attempts !== undefined ? ` attempts=${captcha.attempts}` : "") +
        (frameHost !== undefined ? ` frameHost=${frameHost}` : "") +
        (pageHost !== undefined ? ` pageHost=${pageHost}` : "") +
        "\n",
    );
    let shared: LiveShareStarted | undefined;
    let relayUrl: string | undefined;
    let attemptId: string | undefined;
    const canShare =
      this.liveShare !== undefined &&
      !this.restrictedFenceActive &&
      !this.authority.ceremonyGate.isCeremonyActive();

    if (canShare && this.acquireCoordinatedTakeover !== undefined) {
      let realOrigin = "";
      try {
        realOrigin = new URL(captcha.pageUrl).origin;
      } catch {
        realOrigin = "";
      }
      if (realOrigin.length > 0) {
        const service = captchaServiceName(captcha.pageUrl);
        const isolatedContextId =
          this.ephemeralContextReaper.has(handle.contextId) ||
          this.isolatedContextIds.has(handle.contextId)
            ? handle.contextId
            : undefined;
        const coordinated = await this.acquireCoordinatedTakeover(
          {
            sessionId: this.sessionId,
            realOrigin,
            service,
            quotedReason: `Human check (captcha) required on ${service}`,
            notifyChannel: "auto",
            ...(isolatedContextId !== undefined ? { isolatedContextId } : {}),
            startShare: () =>
              this.startLiveShareForPage(handle, {
                pinId: `share:${handle.pageId}:captcha:${String(++this.captchaSharePinSeq)}`,
                reason: "captcha_needs_human",
                epochBefore: this.authority.ceremonyGate.ceremonyEpoch,
                signal,
              }),
          },
          signal,
        ).catch((error: unknown) => {
          if (signal.aborted || this.closed) throw error;
          return undefined;
        });
        if (coordinated !== undefined) {
          if (coordinated.ended === true) {
            // Owner's coordinated takeover ended/handed back while this call
            // was pending; never publish or reuse a dead share link.
            return {};
          }
          shared = coordinated.share;
          relayUrl = coordinated.relayUrl;
          attemptId = coordinated.attemptId;
          if (
            relayUrl !== undefined &&
            this.currentShare !== undefined &&
            this.currentShare.url === shared.url
          ) {
            this.currentShare.publicUrl = relayUrl;
          }
          // When coordinated relay succeeded, the owner has already been notified
          // with ONLY the authenticated relay URL (never the raw viewer ticket).
          if (relayUrl !== undefined) {
            return {
              shareUrl: relayUrl,
              relayUrl,
              ...(attemptId !== undefined ? { attemptId } : {}),
              expiresAt: coordinated.expiresAt,
            };
          }
        }
      }
    }

    if (shared === undefined && canShare) {
      shared = await this.startLiveShareForPage(handle, {
        pinId: `share:${handle.pageId}:captcha:${String(++this.captchaSharePinSeq)}`,
        reason: "captcha_needs_human",
        epochBefore: this.authority.ceremonyGate.ceremonyEpoch,
        signal,
      }).catch((error: unknown) => {
        // Cancellation or a closed bridge still propagates; any other startup
        // failure falls back to a link-less notification.
        if (signal.aborted || this.closed) throw error;
        return undefined;
      });
    }
    this.notifyCaptchaOwnerAction(handle, captcha, shared, signal);
    return shared !== undefined ? { shareUrl: shared.url, expiresAt: shared.expiresAt } : {};
  }

  private notifyCaptchaOwnerAction(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    captcha: { readonly kind: string; readonly reason: string; readonly pageUrl: string },
    shared: LiveShareStarted | undefined,
    signal: AbortSignal,
  ): void {
    if (this.notifyHeightenedAuth === undefined) return;
    const revision = `${handle.pageId}:${String(handle.docGen)}:captcha`;
    const attemptId = this.sessionId || "session";
    const dedupeKey = `${attemptId}:${revision}`;
    // One alert per share link per page document: a linkless alert (share
    // startup failed) is followed by the link once it exists, and a
    // replacement link (the earlier share was closed, e.g. after a tab
    // switch) is sent too. Repeats of a link, or a linkless repeat after any
    // alert, are deduped.
    const sent = shared !== undefined ? shared.url : "";
    let delivered = this.notifiedCaptchaOwnerActions.get(dedupeKey);
    if (delivered !== undefined && (delivered.has(sent) || sent === "")) return;
    if (delivered === undefined) {
      delivered = new Set();
      this.notifiedCaptchaOwnerActions.set(dedupeKey, delivered);
      if (this.notifiedCaptchaOwnerActions.size > 200) {
        const oldest = this.notifiedCaptchaOwnerActions.keys().next().value as string | undefined;
        if (oldest !== undefined) this.notifiedCaptchaOwnerActions.delete(oldest);
      }
    }
    delivered.add(sent);
    const deliveredSet = delivered;
    const now = new Date();
    const expiresMs = shared !== undefined ? Date.parse(shared.expiresAt) : Number.NaN;
    const windowSeconds = Number.isFinite(expiresMs)
      ? Math.min(3_599, Math.max(1, Math.floor((expiresMs - now.getTime()) / 1000)))
      : 600;
    void this.notifyHeightenedAuth(
      {
        service: captchaServiceName(captcha.pageUrl),
        attempt_id: attemptId,
        challenge_revision: revision,
        digit: null,
        prompt_kind: "captcha",
        ...(shared !== undefined ? { share_url: shared.url } : {}),
        observed_at: now.toISOString(),
        expires_at: Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null,
        window_seconds: windowSeconds,
      },
      signal,
    ).catch(() => {
      // Allow retry on the next escalation if the notification transport failed.
      deliveredSet.delete(sent);
      if (deliveredSet.size === 0 && this.notifiedCaptchaOwnerActions.get(dedupeKey) === deliveredSet) {
        this.notifiedCaptchaOwnerActions.delete(dedupeKey);
      }
    });
  }

  private get restrictedFenceActive(): boolean {
    return this.sessionRestrictedObserve || this.activeRevealFences.size > 0;
  }
  private async armPreRevealFence(
    spec: boolean | { readonly operationId: string; readonly targetRef: string },
    doc: {
      readonly pageId: OpaquePageId;
      readonly docGen: DocumentGeneration;
      readonly handle?: PageHandle;
    },
    source: "click" | "observe",
  ): Promise<number> {
    let resolvedAuth: {
      readonly operationId: string;
      readonly targetRef: string;
      readonly targetNodeIdentity?: string;
    } | null = null;
    const resolveAuthSpec = async (obj: {
      readonly operationId: string;
      readonly targetRef: string;
    }): Promise<{
      readonly operationId: string;
      readonly targetRef: string;
      readonly targetNodeIdentity?: string;
    }> => {
      let targetNodeIdentity: string | undefined;
      if (doc.handle !== undefined && typeof this.driver.resolveTargetRefInfo === "function") {
        const info = await this.driver.resolveTargetRefInfo(
          doc.handle,
          asOpaqueTargetRef(obj.targetRef),
        );
        if (info === null || info.stale === true) {
          throw new BrokerRefusal(
            "target_stale",
            "preRevealFence targetRef is stale or does not belong to the fenced document",
          );
        }
        targetNodeIdentity = info.nodeIdentity;
      }
      return {
        operationId: obj.operationId,
        targetRef: obj.targetRef,
        ...(targetNodeIdentity !== undefined ? { targetNodeIdentity } : {}),
      };
    };

    // Resolve target node identity BEFORE inspecting/mutating `activeRevealFences`
    // so concurrent `page.observe` calls cannot race past an unbound-fence check and
    // overwrite each other's one-time authorization binding.
    if (typeof spec === "object") {
      resolvedAuth = await resolveAuthSpec(spec);
    }

    if (source === "observe") {
      const sameDocFences = [...this.activeRevealFences.values()].filter(
        (f) => f.pageId === doc.pageId && f.docGen === doc.docGen,
      );
      if (resolvedAuth !== null) {
        // Authorization is a ONE-TIME binding for an active reveal: if an active fence
        // on this document is already bound to an operation+target, NEVER allow a later
        // or concurrent `page.observe` to overwrite or weaken it!
        const alreadyBound = sameDocFences.find((f) => f.auth !== null);
        if (alreadyBound !== undefined) {
          throw new BrokerRefusal(
            "restricted_mode_active",
            "Reveal fence authorization is already bound for the active reveal and cannot be replaced",
          );
        }
        // Perform atomic one-time binding on an active unbound fence (e.g. armed by a
        // reveal click with `preRevealFence: true` before the secret node appeared).
        const unbound = sameDocFences.find((f) => f.auth === null);
        if (unbound !== undefined) {
          unbound.auth = resolvedAuth;
          return unbound.epoch;
        }
      } else {
        // Bare `preRevealFence: true` on `page.observe`: keep any existing fence intact.
        if (sameDocFences.length > 0) {
          return sameDocFences[sameDocFences.length - 1]!.epoch;
        }
      }
    }

    this.preRevealFenceEpochSeq += 1;
    const epoch = this.preRevealFenceEpochSeq;
    this.activeRevealFences.set(epoch, {
      epoch,
      pageId: doc.pageId,
      docGen: doc.docGen,
      auth: resolvedAuth,
    });
    return epoch;
  }
  private findMatchingRevealFenceEpoch(
    pageId: OpaquePageId,
    docGen: DocumentGeneration,
    operationId: string,
    rawTargetRef: string,
    targetNodeIdentity?: string,
  ): number | null {
    for (const fence of this.activeRevealFences.values()) {
      if (fence.pageId !== pageId || fence.docGen !== docGen || fence.auth === null) {
        continue;
      }
      if (fence.auth.operationId !== operationId) continue;
      const targetMatches =
        fence.auth.targetNodeIdentity !== undefined && targetNodeIdentity !== undefined
          ? fence.auth.targetNodeIdentity === targetNodeIdentity
          : fence.auth.targetRef === rawTargetRef;
      if (targetMatches) {
        return fence.epoch;
      }
    }
    return null;
  }
  private disarmPreRevealFence(expectedEpoch?: number): void {
    if (expectedEpoch === undefined) {
      this.activeRevealFences.clear();
      return;
    }
    this.activeRevealFences.delete(expectedEpoch);
  }
  private disarmPreRevealFenceIfDocGone(pageId: OpaquePageId, nextDocGen?: DocumentGeneration): void {
    for (const [epoch, fence] of this.activeRevealFences) {
      if (fence.pageId === pageId && (nextDocGen === undefined || nextDocGen !== fence.docGen)) {
        this.activeRevealFences.delete(epoch);
      }
    }
  }
  private readonly pendingWireCaptures = new Map<
    string,
    {
      readonly confirmToken: string;
      readonly opScopeKey: string;
      readonly nameScopeKey: string;
      readonly destination: string;
      readonly fieldNames: readonly string[];
      readonly origin: string;
      readonly name: string;
      readonly paramsFingerprint: string;
      readonly fenceEpoch: number | null;
    }
  >();
  private readonly confirmedWireCaptures = new Map<
    string,
    {
      readonly confirmToken: string;
      readonly stored: boolean;
      readonly entryId?: string;
      readonly paramsFingerprint: string;
      readonly fenceEpoch: number | null;
    }
  >();
  private readonly captureOperations = new Map<
    string,
    | {
        readonly status: "committed";
        readonly entryId: string;
        readonly destination: string;
        readonly fieldNames: readonly string[];
        readonly origin: string;
        readonly paramsFingerprint: string;
        readonly fenceEpoch: number | null;
      }
    | {
        readonly status: "in_flight" | "ambiguous";
        readonly name: string;
        readonly origin: string;
        readonly destination: string;
        readonly paramsFingerprint: string;
        readonly fenceEpoch: number | null;
      }
  >();
  private readonly captureCreateOnlyNames = new Map<string, string>();
  private readonly inFlightApprovals = new Map<string, BrokerRpcMethod>();
  private readonly disconnectedApprovals = new Set<string>();
  private readonly recordedApprovalIds = new Set<string>();
  private readonly ephemeralContextReaper = new EphemeralIdleReaper();
  private readonly isolatedContextIds = new Set<OpaqueContextId>();
  private readonly activeSharePins = new Map<string, () => void>();
  /** The pin and link of the live share currently held; one pin per share. */
  private currentShare: { pinId: string; url: string; publicUrl?: string } | undefined;
  private captchaSharePinSeq = 0;
  private readonly pendingApprovalPins = new Map<
    string,
    { unpin: () => void; timer: ReturnType<typeof setTimeout> }
  >();
  private shareActive = false;
  private activeShareStopPromise: Promise<void> | null = null;
  private readonly unregisterCeremonySilencer: () => void;
  private readonly receipts: BrokerCallReceipt[] = [];
  private bridgeAbort = new AbortController();
  private closed = false;

  constructor(options: ReplBrokerBridgeOptions) {
    this.authority = options.authority;
    this.sessionId = options.sessionId;
    this.principal = { ...options.principal };
    this.driver = options.driver;
    this.vault = options.vault;
    this.gmail = options.gmail;
    this.identities = options.identities;
    this.googleProfile = options.googleProfile;
    if (options.liveShare !== undefined) this.liveShare = options.liveShare;
    if (options.withAgentAction !== undefined) this.withAgentAction = options.withAgentAction;
    if (options.notifyHeightenedAuth !== undefined) {
      this.notifyHeightenedAuth = options.notifyHeightenedAuth;
    }
    if (options.notifyHumanTakeover !== undefined) {
      this.notifyHumanTakeover = options.notifyHumanTakeover;
    }
    if (options.acquireCoordinatedTakeover !== undefined) {
      this.acquireCoordinatedTakeover = options.acquireCoordinatedTakeover;
    }
    if (options.onShareStopped !== undefined) {
      this.onShareStopped = options.onShareStopped;
    }
    if (options.onPinSession !== undefined) this.onPinSession = options.onPinSession;
    if (options.onTouchSession !== undefined) this.onTouchSession = options.onTouchSession;
    if (options.defaultEphemeralIdleTtlMs !== undefined) {
      this.defaultEphemeralIdleTtlMs = options.defaultEphemeralIdleTtlMs;
    }
    this.pendingApprovalPinTtlMs = Math.max(
      1,
      options.pendingApprovalPinTtlMs ?? DEFAULT_PENDING_APPROVAL_PIN_TTL_MS,
    );
    this.getAccountIdFn = options.getAccountId ?? (() => null);
    this.captureDestination = options.captureDestination
      ? Object.freeze(
          options.captureDestination.kind === "caller_sink"
            ? {
                kind: "caller_sink" as const,
                sinkId:
                  typeof options.captureDestination.sinkId === "string" &&
                  options.captureDestination.sinkId.trim().length > 0
                    ? options.captureDestination.sinkId.trim()
                    : "default",
              }
            : { ...options.captureDestination },
        )
      : Object.freeze({ kind: "vault" as const, provider: "squire" as const });
    this.captureDestinationExplicit = options.captureDestinationExplicit === true;
    if (options.callerCaptureSink !== undefined) {
      this.callerCaptureSink = options.callerCaptureSink;
    }
    this.sessionRestrictedObserve = options.restrictedObserve === true;
    this.activeRevealFences.clear();
    const journal = options.journal ?? options.authority.ceremonyJournal;
    if (journal !== undefined) {
      this.journal = journal;
    }
    // End any active viewer stream and release share pins the instant an
    // exclusive ceremony begins, so no already-open viewer can observe secret
    // fill or send input during a ceremony. Skip registration on sessionless
    // vault bridges that have no liveShare provider.
    this.unregisterCeremonySilencer =
      this.liveShare !== undefined
        ? this.authority.ceremonyGate.registerProducerSilencer({
            onSilence: () => {
              if (this.shareActive || this.activeSharePins.size > 0) {
                this.shareActive = false;
                const stopOp = Promise.resolve(this.liveShare?.stopShare())
                  .then(
                    () => undefined,
                    () => undefined,
                  )
                  .finally(() => {
                    if (this.activeShareStopPromise === stopOp) {
                      this.activeShareStopPromise = null;
                    }
                  });
                this.activeShareStopPromise = stopOp;
                this.releaseAllSharePins();
              }
            },
            onResume: () => undefined,
          })
        : () => undefined;
  }

  private pinAll(
    kind: SessionReapPinKind,
    contextId?: OpaqueContextId,
    pinId?: string,
  ): () => void {
    const unpinSession = this.onPinSession?.(kind, pinId);
    const unpinContext =
      contextId !== undefined
        ? this.ephemeralContextReaper.pin(contextId, kind, pinId)
        : undefined;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unpinContext?.();
      unpinSession?.();
    };
  }

  private releaseSharePin(sharePinId: string): void {
    if (this.currentShare?.pinId === sharePinId) this.currentShare = undefined;
    const unpin = this.activeSharePins.get(sharePinId);
    if (unpin !== undefined) {
      this.activeSharePins.delete(sharePinId);
      unpin();
    }
    if (this.activeSharePins.size === 0) {
      this.shareActive = false;
    }
  }

  /** Record a live-share control transition so in-flight observe/screenshot calls fence cleanly. */
  noteHumanControlChanged(state: "agent" | "human"): void {
    if (state === "human") {
      this.humanControlEpoch += 1;
    }
  }

  private isHumanControlActive(): boolean {
    if (!this.shareActive) return false;
    return this.liveShare?.getControlState?.() === "human";
  }

  private assertAgentCanMutate(method: string): void {
    if (this.isHumanControlActive()) {
      throw new BrokerRefusal(
        "human_control_active",
        `${method} refused while a human controls the browser; wait for handback before running mutating actions`,
      );
    }
  }

  private isManagedLiveShareActive(): boolean {
    if (!this.shareActive) return false;
    return this.liveShare?.getControlState !== undefined && this.liveShare.isShareLive?.() === true;
  }

  /** Await any in-flight atomic vault fill before transferring control to a human viewer. */
  async waitForAtomicVaultOperation(): Promise<void> {
    while (this.atomicVaultOps.size > 0) {
      await Promise.allSettled([...this.atomicVaultOps]);
    }
  }

  private trackAtomicVaultOperation<T>(work: () => Promise<T>): Promise<T> {
    const p = work();
    this.atomicVaultOps.add(p);
    void p.finally(() => {
      this.atomicVaultOps.delete(p);
    });
    return p;
  }

  private assertVaultFillAllowedDuringShare(method: string): void {
    if (this.isHumanControlActive()) {
      throw new BrokerRefusal(
        "human_control_active",
        `${method} refused while a human controls the live browser; wait for handback`,
      );
    }
    if (this.isManagedLiveShareActive()) {
      throw new BrokerRefusal(
        "share_active_refused",
        `${method} refused while a live browser share is active; stop the share first`,
      );
    }
  }

  private runAgentBrowserAction<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.isHumanControlActive()) {
      return Promise.reject(
        new BrokerRefusal(
          "human_control_active",
          "A human currently controls the browser; wait for handback before running mutating actions",
        ),
      );
    }
    return this.withAgentAction !== undefined ? this.withAgentAction(action, signal) : action();
  }

  private holdPendingApprovalPin(approvalId: string, contextId: OpaqueContextId): void {
    const existing = this.pendingApprovalPins.get(approvalId);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        this.releasePendingApprovalPin(approvalId);
      }, this.pendingApprovalPinTtlMs);
      timer.unref?.();
      existing.timer = timer;
      return;
    }
    const unpin = this.pinAll("ceremony", contextId, `approval:${approvalId}`);
    const timer = setTimeout(() => {
      this.releasePendingApprovalPin(approvalId);
    }, this.pendingApprovalPinTtlMs);
    timer.unref?.();
    this.pendingApprovalPins.set(approvalId, { unpin, timer });
  }

  private releasePendingApprovalPin(approvalId: string): void {
    const entry = this.pendingApprovalPins.get(approvalId);
    if (entry === undefined) return;
    this.pendingApprovalPins.delete(approvalId);
    clearTimeout(entry.timer);
    entry.unpin();
  }

  private releaseAllPendingApprovalPins(): void {
    const entries = [...this.pendingApprovalPins.values()];
    this.pendingApprovalPins.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.unpin();
    }
  }

  private releaseAllSharePins(): void {
    this.shareActive = false;
    this.currentShare = undefined;
    const entries = [...this.activeSharePins.values()];
    this.activeSharePins.clear();
    for (const unpin of entries) {
      unpin();
    }
  }

  private async stopActiveShareForCeremony(): Promise<void> {
    if (this.activeShareStopPromise !== null) {
      await this.activeShareStopPromise;
    }
    if (!this.shareActive && this.activeSharePins.size === 0) return;
    this.shareActive = false;
    try {
      await this.liveShare?.stopShare();
    } catch {
      // Best-effort share teardown before secret fill.
    } finally {
      this.releaseAllSharePins();
    }
  }

  isShareActive(): boolean {
    return this.shareActive;
  }

  isEphemeralContextTracked(contextId: OpaqueContextId): boolean {
    return this.ephemeralContextReaper.has(contextId);
  }

  private currentAccountId(): string | null {
    return this.getAccountIdFn() ?? null;
  }

  /** Transfer bridge principal ownership and pending WAL approvals after a broker-authorized handoff/resume. */
  transferPrincipal(nextPrincipal: BrokerPrincipal): void {
    const previousPrincipal = this.principal;
    this.principal = { ...nextPrincipal };
    if (this.recordedApprovalIds.size > 0 && this.journal !== undefined) {
      this.journal.transferPendingApprovals(
        [...this.recordedApprovalIds],
        previousPrincipal,
        this.principal,
      );
    }
  }

  allReceipts(): readonly BrokerCallReceipt[] {
    return this.receipts;
  }

  /**
   * Called when the child worker or client connection crashes/disconnects.
   * Fences any in-flight ceremony work, transitions in-flight journaled
   * approvals to `outcome_unknown` in WAL, and returns the durable
   * `outcome_unknown` receipts so the interrupted caller receives them directly.
   */
  onWorkerDisconnect(reason = "worker_disconnected_post_submit"): BrokerCallReceipt[] {
    const abortReason = new BrokerRefusal("worker_disconnected", reason);
    if (!this.bridgeAbort.signal.aborted) {
      this.bridgeAbort.abort(abortReason);
    }
    const unknownReceipts: BrokerCallReceipt[] = [];
    const seen = new Set<string>();
    for (const [approvalId, method] of this.inFlightApprovals) {
      this.disconnectedApprovals.add(approvalId);
      const rec = this.journal?.markWorkerDisconnected(approvalId, reason);
      if (rec !== null && rec !== undefined && rec.status === "outcome_unknown") {
        seen.add(rec.approvalId);
        const receipt = journalRecordToCallReceipt(rec, method);
        this.receipts.push(receipt);
        unknownReceipts.push(receipt);
      }
    }
    const principalUnknowns =
      this.journal?.markPrincipalInFlightUnknown(this.principal.clientId, reason) ?? [];
    for (const rec of principalUnknowns) {
      if (seen.has(rec.approvalId)) continue;
      seen.add(rec.approvalId);
      const method: BrokerRpcMethod = rec.kind === "login" ? "vault.login" : "vault.pay";
      const receipt = journalRecordToCallReceipt(rec, method);
      this.receipts.push(receipt);
      unknownReceipts.push(receipt);
    }
    if (!this.closed) {
      this.bridgeAbort = new AbortController();
    }
    return unknownReceipts;
  }

  close(reason = "session_closed"): BrokerCallReceipt[] {
    this.closed = true;
    this.unregisterCeremonySilencer();
    this.recordedApprovalIds.clear();
    if (this.shareActive || this.activeSharePins.size > 0) {
      void this.liveShare?.stopShare().catch(() => undefined);
    }
    this.releaseAllSharePins();
    this.releaseAllPendingApprovalPins();
    this.ephemeralContextReaper.closeAll();
    return this.onWorkerDisconnect(reason);
  }

  private assertNotFenced(signal?: AbortSignal): void {
    if (this.closed) {
      throw new BrokerRefusal("stale_lease", "REPL session bridge is closed");
    }
    if (signal?.aborted) {
      const reason = signal.reason;
      if (reason instanceof BrokerRefusal) throw reason;
      throw new BrokerRefusal("cancelled", "Operation fenced by disconnect or cancellation");
    }
  }

  private async resolveAndBindPage(
    scoped: {
      contextId?: string | undefined;
      pageId?: string | undefined;
      docGen?: number | undefined;
    },
    opts: { touchEphemeral?: boolean } = {},
  ): Promise<{
    pageInfo: OpaquePageInfo;
    handle: PageHandle & { readonly docGen: DocumentGeneration };
  }> {
    const pages = await this.driver.listPages();
    const liveInfo =
      scoped.pageId !== undefined
        ? pages.find((p) => p.handle.pageId === scoped.pageId)
        : await this.driver.currentPage();
    if (liveInfo === undefined) {
      throw new BrokerRefusal("stale_lease", "Opaque pageId does not name a live page");
    }
    const expectedContextId =
      scoped.contextId !== undefined
        ? asOpaqueContextId(scoped.contextId)
        : liveInfo.handle.contextId;
    const expectedPageId =
      scoped.pageId !== undefined ? asOpaquePageId(scoped.pageId) : liveInfo.handle.pageId;
    const expectedDocGen =
      scoped.docGen !== undefined ? asDocumentGeneration(scoped.docGen) : liveInfo.handle.docGen;

    try {
      this.authority.revalidateHandle(this.principal, this.sessionId, {
        contextId: liveInfo.handle.contextId,
        pageId: liveInfo.handle.pageId,
        docGen: liveInfo.handle.docGen,
        topOrigin: liveInfo.origin,
      });
    } catch (err) {
      if (err instanceof BrokerRefusal && err.code === "stale_lease") {
        this.authority.bindSessionHandle(this.principal, this.sessionId, {
          contextId: liveInfo.handle.contextId,
          pageId: liveInfo.handle.pageId,
          docGen: liveInfo.handle.docGen,
          topOrigin: liveInfo.origin,
        });
      } else if (
        err instanceof BrokerRefusal &&
        (err.code === "stale_doc_gen" || err.code === "binding_mismatch")
      ) {
        this.authority.updateHandleGeneration(
          this.sessionId,
          liveInfo.handle.pageId,
          liveInfo.handle.docGen,
          liveInfo.origin,
        );
      } else {
        throw err;
      }
    }

    this.authority.revalidateHandle(this.principal, this.sessionId, {
      contextId: expectedContextId,
      pageId: expectedPageId,
      docGen: expectedDocGen,
    });
    if (opts.touchEphemeral !== false) {
      this.ephemeralContextReaper.touch(liveInfo.handle.contextId);
    }

    return { pageInfo: liveInfo, handle: liveInfo.handle };
  }

  private async revalidateLiveDelivery(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    expectedOrigin?: string,
    opts?: { allowActiveCeremony?: boolean; ceremonyEpochBefore?: number },
  ): Promise<OpaquePageInfo> {
    if (opts?.allowActiveCeremony !== true) {
      if (opts?.ceremonyEpochBefore !== undefined) {
        this.authority.ceremonyGate.assertCeremonyEpochUnchanged(
          opts.ceremonyEpochBefore,
          "REPL delivery",
        );
      } else {
        this.authority.ceremonyGate.assertNoActiveCeremony("REPL delivery");
      }
    }
    const live = (await this.driver.listPages()).find((p) => p.handle.pageId === handle.pageId);
    if (live === undefined) {
      throw new BrokerRefusal("stale_lease", "Page closed before result delivery");
    }
    if (live.handle.contextId !== handle.contextId) {
      throw new BrokerRefusal("binding_mismatch", "Page context changed before result delivery");
    }
    if (live.handle.docGen !== handle.docGen) {
      this.authority.updateHandleGeneration(
        this.sessionId,
        live.handle.pageId,
        live.handle.docGen,
        live.origin,
      );
      throw new BrokerRefusal(
        "stale_doc_gen",
        `Document generation changed before delivery (expected ${String(handle.docGen)}, live ${String(live.handle.docGen)})`,
      );
    }
    if (expectedOrigin !== undefined && live.origin !== expectedOrigin) {
      throw new BrokerRefusal(
        "binding_mismatch",
        `Page origin changed before delivery (expected ${expectedOrigin}, live ${live.origin})`,
      );
    }
    this.authority.revalidateHandle(this.principal, this.sessionId, {
      contextId: handle.contextId,
      pageId: handle.pageId,
      docGen: handle.docGen,
      ...(expectedOrigin !== undefined ? { topOrigin: expectedOrigin } : {}),
    });
    return live;
  }

  private async resolveLiveRecipientFrame(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    recipient: PinnedRecipientSpec,
  ): Promise<{ livePage: OpaquePageInfo; liveFrame: OpaqueFrameInfo | null }> {
    const livePage = await this.revalidateLiveDelivery(handle, recipient.topOrigin, {
      allowActiveCeremony: true,
    });
    if (recipient.isMainFrame) {
      const actual: FrameBindingActual = {
        topOrigin: livePage.origin,
        frameOrigin: livePage.origin,
        framePath: "main",
        frameDocGen: livePage.handle.docGen,
      };
      assertFrameTargetBinding(
        {
          topOrigin: recipient.topOrigin,
          recipientFrameOrigin: recipient.recipientFrameOrigin,
          framePath: "main",
          frameDocGen: recipient.frameDocGen,
        },
        actual,
      );
      return { livePage, liveFrame: null };
    }

    // Resolve by framePath AND pin/verify exact original `frameId` so a same-origin,
    // same-path, same-docGen=1 replacement iframe with a new frameId is ALWAYS rejected!
    const info = await this.driver.resolveFrameInfo(livePage.handle, {
      framePath: recipient.framePath,
    });
    const actual: FrameBindingActual | null =
      info === null
        ? null
        : {
            topOrigin: livePage.origin,
            frameOrigin: info.frameOrigin,
            frameId: info.frameId,
            framePath: info.framePath,
            frameDocGen: info.frameDocGen,
          };
    assertFrameTargetBinding(
      {
        topOrigin: recipient.topOrigin,
        recipientFrameOrigin: recipient.recipientFrameOrigin,
        ...(recipient.frameId !== undefined ? { frameId: recipient.frameId } : {}),
        framePath: recipient.framePath,
        frameDocGen: recipient.frameDocGen,
      },
      actual,
    );
    if (info !== null && recipient.frameId === undefined) {
      // Lock the original frameId on first resolution for the entire ceremony!
      recipient.frameId = info.frameId;
    }
    return { livePage, liveFrame: info };
  }

  private async readSignupGmail(
    kind: "code" | "link",
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    origin: string,
    options: GmailVerificationOptions,
    signal: AbortSignal,
  ): Promise<GmailVerificationResult> {
    const gmail = this.gmail;
    if (
      gmail === undefined ||
      handle.contextId !== gmail.contextId ||
      verificationSite(origin) === null
    ) {
      return { status: "unavailable" };
    }
    await this.revalidateLiveDelivery(handle, origin);
    return await this.authority.executeFencedRpc(
      this.principal,
      this.sessionId,
      async (readSignal) => {
        try {
          const result = await gmail.read(kind, origin, options, readSignal);
          this.assertNotFenced(readSignal);
          return result;
        } catch {
          this.assertNotFenced(readSignal);
          // Gmail transport errors can contain a search URL or private mail data.
          return { status: "unavailable" };
        }
      },
      { serialize: false, signal },
    );
  }

  private buildRecipientSpec(params: {
    topOrigin: string;
    recipientFrameOrigin?: string | undefined;
    frameId?: string | undefined;
    framePath?: string | undefined;
    frameDocGen?: number | undefined;
    pageDocGen: DocumentGeneration;
  }): PinnedRecipientSpec {
    const framePath = params.framePath ?? "main";
    const isMainFrame = framePath === "main";
    const recipientFrameOrigin = params.recipientFrameOrigin ?? params.topOrigin;
    if (isMainFrame) {
      if (recipientFrameOrigin !== params.topOrigin) {
        throw new BrokerRefusal(
          "target_binding_mismatch",
          `Main-frame recipient origin (${recipientFrameOrigin}) must equal topOrigin (${params.topOrigin})`,
        );
      }
      if (params.frameDocGen !== undefined && params.frameDocGen !== params.pageDocGen) {
        throw new BrokerRefusal(
          "target_binding_mismatch",
          `Main-frame frameDocGen (${params.frameDocGen}) does not match live page docGen (${params.pageDocGen})`,
        );
      }
      return {
        topOrigin: params.topOrigin,
        recipientFrameOrigin,
        framePath: "main",
        frameDocGen: params.pageDocGen,
        isMainFrame: true,
        ...(params.frameId !== undefined ? { frameId: params.frameId } : {}),
      };
    }
    if (params.frameDocGen === undefined) {
      throw new BrokerRefusal(
        "target_binding_mismatch",
        `Child-frame secret target (${framePath}) requires an explicit frameDocGen`,
      );
    }
    return {
      topOrigin: params.topOrigin,
      recipientFrameOrigin,
      framePath,
      frameDocGen: asDocumentGeneration(params.frameDocGen),
      isMainFrame: false,
      ...(params.frameId !== undefined ? { frameId: params.frameId } : {}),
    };
  }

  async dispatch(
    callId: string,
    method: BrokerRpcMethod,
    rawParams: Record<string, unknown>,
    requestSignal?: AbortSignal,
  ): Promise<RpcDispatchResult> {
    if (
      method === "vault.login" ||
      method === "vault.otp" ||
      method === "vault.pay" ||
      method === "vault.captureFromPage"
    ) {
      return await this.trackAtomicVaultOperation(() =>
        this.dispatchInner(callId, method, rawParams, requestSignal),
      );
    }
    return await this.dispatchInner(callId, method, rawParams, requestSignal);
  }

  private async dispatchInner(
    callId: string,
    method: BrokerRpcMethod,
    rawParams: Record<string, unknown>,
    requestSignal?: AbortSignal,
  ): Promise<RpcDispatchResult> {
    const startedAt = Date.now();
    const composedSignal = composeOperatorSignals([
      this.bridgeAbort.signal,
      ...(requestSignal !== undefined ? [requestSignal] : []),
    ]);
    const callSignal = composedSignal.signal;

    let receiptContextId: OpaqueContextId | undefined;
    let receiptPageId: OpaquePageId | undefined;
    let receiptDocGen: DocumentGeneration | undefined;
    let receiptApprovalId: string | undefined;
    let receiptSubmitIntentId: string | undefined;
    let receiptDispatchCount: number | undefined;
    let receiptReconciliationRequired: boolean | undefined;
    let receiptOutputTruncated: boolean | undefined;
    let receiptOpenerPageId: OpaquePageId | null | undefined;
    let receiptTriggeringActionId: string | undefined;
    let receiptOpenedPages: TabLineageEntry[] | undefined;
    let receiptClosedPages: TabLineageEntry[] | undefined;
    let callerSinkDelivery: BrokerCallerSinkDelivery | undefined;
    let callerSinkReconcile: BrokerCallerSinkReconcile | undefined;

    const recordReceipt = (
      status: BrokerCallReceipt["status"],
      extra?: {
        code?: string;
        message?: string;
        reason?: string;
        kind?: string;
        detail?: string;
        frameHost?: string;
        shareUrl?: string;
        approvalKind?: BrokerCallReceipt["approvalKind"];
        approvalExpiresAt?: string;
      },
    ): BrokerCallReceipt => {
      // Action receipts (page.click / page.navigate) report ONLY pages correlated to
      // that specific action; retained/delayed/unattributed lifecycle events drain on
      // subsequent non-action receipts (e.g. browser.pages, page.observe).
      if (
        receiptTriggeringActionId === undefined &&
        typeof this.driver.drainLineageEvents === "function"
      ) {
        const drained = this.driver.drainLineageEvents();
        if (drained.openedPages.length > 0) {
          const existing = receiptOpenedPages ?? [];
          const seenIds = new Set(existing.map((e) => e.pageId));
          const merged = [...existing];
          for (const entry of drained.openedPages) {
            if (!seenIds.has(entry.pageId)) {
              seenIds.add(entry.pageId);
              merged.push(scrubLineageEntry(entry));
            }
          }
          receiptOpenedPages = merged;
        }
        if (drained.closedPages.length > 0) {
          const existing = receiptClosedPages ?? [];
          const seenIds = new Set(existing.map((e) => e.pageId));
          const merged = [...existing];
          for (const entry of drained.closedPages) {
            if (!seenIds.has(entry.pageId)) {
              seenIds.add(entry.pageId);
              merged.push(scrubLineageEntry(entry));
            }
          }
          receiptClosedPages = merged;
        }
      }
      const scrubbedCode =
        extra?.code !== undefined ? this.authority.ceremonyGate.scrubValue(extra.code) : undefined;
      const scrubbedMessage =
        extra?.message !== undefined
          ? this.authority.ceremonyGate.scrubValue(extra.message)
          : undefined;
      const scrubbedReason =
        extra?.reason !== undefined
          ? this.authority.ceremonyGate.scrubValue(extra.reason)
          : undefined;
      const scrubbedKind =
        extra?.kind !== undefined ? this.authority.ceremonyGate.scrubValue(extra.kind) : undefined;
      const scrubbedDetail =
        extra?.detail !== undefined
          ? this.authority.ceremonyGate.scrubValue(extra.detail)
          : undefined;
      const scrubbedFrameHost =
        extra?.frameHost !== undefined
          ? this.authority.ceremonyGate.scrubValue(extra.frameHost)
          : undefined;
      const receipt: BrokerCallReceipt = {
        version: 1,
        callId,
        method,
        status,
        principal: { ...this.principal },
        startedAt,
        finishedAt: Date.now(),
        ...(receiptContextId !== undefined ? { contextId: receiptContextId } : {}),
        ...(receiptPageId !== undefined ? { pageId: receiptPageId } : {}),
        ...(receiptDocGen !== undefined ? { docGen: receiptDocGen } : {}),
        ...(receiptApprovalId !== undefined ? { approvalId: receiptApprovalId } : {}),
        ...(extra?.approvalKind !== undefined ? { approvalKind: extra.approvalKind } : {}),
        ...(extra?.approvalExpiresAt !== undefined
          ? { approvalExpiresAt: extra.approvalExpiresAt }
          : {}),
        ...(receiptSubmitIntentId !== undefined ? { submitIntentId: receiptSubmitIntentId } : {}),
        ...(receiptDispatchCount !== undefined ? { dispatchCount: receiptDispatchCount } : {}),
        ...(receiptReconciliationRequired !== undefined
          ? { reconciliationRequired: receiptReconciliationRequired }
          : {}),
        ...(receiptOutputTruncated !== undefined ? { outputTruncated: receiptOutputTruncated } : {}),
        ...(receiptOpenerPageId !== undefined ? { openerPageId: receiptOpenerPageId } : {}),
        ...(receiptTriggeringActionId !== undefined
          ? { triggeringActionId: receiptTriggeringActionId }
          : {}),
        ...(receiptOpenedPages !== undefined
          ? { openedPages: this.authority.ceremonyGate.scrubValue(receiptOpenedPages) }
          : {}),
        ...(receiptClosedPages !== undefined
          ? { closedPages: this.authority.ceremonyGate.scrubValue(receiptClosedPages) }
          : {}),
        ...(scrubbedCode !== undefined ? { code: scrubbedCode } : {}),
        ...(scrubbedMessage !== undefined ? { message: scrubbedMessage } : {}),
        ...(scrubbedReason !== undefined ? { reason: scrubbedReason } : {}),
        ...(scrubbedKind !== undefined ? { kind: scrubbedKind } : {}),
        ...(scrubbedDetail !== undefined ? { detail: scrubbedDetail } : {}),
        ...(scrubbedFrameHost !== undefined ? { frameHost: scrubbedFrameHost } : {}),
        ...(extra?.shareUrl !== undefined ? { shareUrl: extra.shareUrl } : {}),
      };
      this.receipts.push(receipt);
      return receipt;
    };

    try {
      this.assertNotFenced(callSignal);
      if (method !== "page.stopShare" && method !== "page.shareStatus") {
        this.onTouchSession?.();
      }

      // Pre-queue human-control guard: fail fast BEFORE entering any serialized
      // queue so mutating RPCs never sit queued behind slow work while a human
      // holds control (rechecked again at dispatch).
      if (
        method === "vault.login" ||
        method === "vault.otp" ||
        method === "vault.pay" ||
        method === "vault.verifyEmail"
      ) {
        this.assertVaultFillAllowedDuringShare(method);
      } else if (
        method === "browser.newPage" ||
        method === "browser.closePage" ||
        method === "browser.newContext" ||
        method === "page.navigate" ||
        method === "page.click" ||
        method === "page.type" ||
        method === "page.fillIdentity" ||
        method === "page.select" ||
        method === "page.press" ||
        method === "page.scroll" ||
        method === "page.evaluate" ||
        method === "page.frame.evaluate" ||
        method === "page.answerDialog" ||
        method === "vault.captureFromPage"
      ) {
        this.assertAgentCanMutate(method);
      }

      let result: unknown;

      switch (method) {
        case "browser.pages": {
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const pages = await this.driver.listPages();
              this.assertNotFenced(signal);
              return pages.map((p) => ({
                contextId: p.handle.contextId,
                pageId: p.handle.pageId,
                docGen: p.handle.docGen,
                url: scrubPlannerVisibleUrl(p.url),
                origin: p.origin,
                ...(p.openerPageId !== undefined ? { openerPageId: p.openerPageId } : {}),
                ...(p.triggeringActionId !== undefined
                  ? { triggeringActionId: p.triggeringActionId }
                  : {}),
              }));
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "browser.currentPage": {
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const current = await this.driver.currentPage();
              this.assertNotFenced(signal);
              this.authority.bindSessionHandle(this.principal, this.sessionId, {
                contextId: current.handle.contextId,
                pageId: current.handle.pageId,
                docGen: current.handle.docGen,
                topOrigin: current.origin,
              });
              receiptContextId = current.handle.contextId;
              receiptPageId = current.handle.pageId;
              receiptDocGen = current.handle.docGen;
              return {
                contextId: current.handle.contextId,
                pageId: current.handle.pageId,
                docGen: current.handle.docGen,
                url: scrubPlannerVisibleUrl(current.url),
                origin: current.origin,
                ...(current.openerPageId !== undefined
                  ? { openerPageId: current.openerPageId }
                  : {}),
                ...(current.triggeringActionId !== undefined
                  ? { triggeringActionId: current.triggeringActionId }
                  : {}),
              };
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "browser.newPage": {
          const parsed = z
            .object({ url: z.string().min(1).optional() })
            .strict()
            .parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              this.assertAgentCanMutate("browser.newPage");
              const created = await this.driver.newPage(
                parsed.url !== undefined ? { url: parsed.url } : undefined,
              );
              this.assertNotFenced(signal);
              this.authority.bindSessionHandle(this.principal, this.sessionId, {
                contextId: created.handle.contextId,
                pageId: created.handle.pageId,
                docGen: created.handle.docGen,
                topOrigin: created.origin,
              });
              receiptContextId = created.handle.contextId;
              receiptPageId = created.handle.pageId;
              receiptDocGen = created.handle.docGen;
              return {
                contextId: created.handle.contextId,
                pageId: created.handle.pageId,
                docGen: created.handle.docGen,
                url: created.url,
                origin: created.origin,
              };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "browser.closePage": {
          const parsed = z
            .object({ pageId: z.string().min(1) })
            .strict()
            .parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const { handle } = await this.resolveAndBindPage({ pageId: parsed.pageId });
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              await this.runAgentBrowserAction(
                () => this.driver.closePage(handle),
                signal,
              );
              const remainingInContext = (await this.driver.listPages()).some(
                (p) => p.handle.contextId === handle.contextId,
              );
              if (!remainingInContext) {
                this.ephemeralContextReaper.unregister(handle.contextId);
              }
              this.disarmPreRevealFenceIfDocGone(handle.pageId);
              return { closed: true, pageId: handle.pageId };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "browser.newContext": {
          const parsed = newContextSchema.parse(rawParams);
          if (this.driver.newContext === undefined) {
            throw new BrokerRefusal(
              "new_context_unsupported",
              "Browser driver does not support isolated browser.newContext",
            );
          }
          const ephemeral = parsed.ephemeral ?? true;
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              this.assertAgentCanMutate("browser.newContext");
              const created = await this.driver.newContext!({
                ephemeral,
                ...(parsed.url !== undefined ? { url: parsed.url } : {}),
              });
              this.assertNotFenced(signal);
              this.authority.bindSessionHandle(this.principal, this.sessionId, {
                contextId: created.handle.contextId,
                pageId: created.handle.pageId,
                docGen: created.handle.docGen,
                topOrigin: created.origin,
              });
              receiptContextId = created.handle.contextId;
              receiptPageId = created.handle.pageId;
              receiptDocGen = created.handle.docGen;
              this.isolatedContextIds.add(created.handle.contextId);
              if (ephemeral) {
                const idleTtlMs = parsed.idleTtlMs ?? this.defaultEphemeralIdleTtlMs;
                this.ephemeralContextReaper.register(created.handle.contextId, {
                  ...(idleTtlMs !== undefined ? { idleTtlMs } : {}),
                  onReap: async () => {
                    await this.driver.closeContext?.(created.handle.contextId);
                  },
                });
              }
              return {
                contextId: created.handle.contextId,
                pageId: created.handle.pageId,
                docGen: created.handle.docGen,
                url: created.url,
                origin: created.origin,
                ephemeral,
              };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "browser.identities": {
          z.object({}).strict().parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              if (this.identities === undefined) {
                return {
                  profile: null,
                  ephemeral: false,
                  google: [],
                  defaultGoogleEmail: null,
                  github: [],
                  defaultGitHubUsername: null,
                } satisfies ProfileProviderIdentities;
              }
              const current = await this.driver.currentPage().catch(() => null);
              this.assertNotFenced(signal);
              if (current !== null && current.handle.contextId !== this.identities.contextId) {
                return {
                  profile: null,
                  ephemeral: true,
                  google: [],
                  defaultGoogleEmail: null,
                  github: [],
                  defaultGitHubUsername: null,
                } satisfies ProfileProviderIdentities;
              }
              const identities = await this.identities.read(signal);
              this.assertNotFenced(signal);
              return identities;
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.navigate": {
          const parsed = navigateSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const { handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptOpenerPageId = handle.pageId;
              receiptTriggeringActionId = callId;
              const pagesBefore =
                this.driver.beginActionLineage === undefined
                  ? await this.driver.listPages()
                  : undefined;
              const finishLineage = this.driver.beginActionLineage?.(callId, handle.pageId);
              try {
                await this.runAgentBrowserAction(
                  () => this.driver.navigate(parsed.url, handle),
                  signal,
                );
              } finally {
                if (finishLineage !== undefined) {
                  const delta: ActionTabLineageDelta = finishLineage();
                  receiptOpenedPages = delta.openedPages.map(scrubLineageEntry);
                  receiptClosedPages = delta.closedPages.map(scrubLineageEntry);
                }
              }
              this.assertNotFenced(signal);
              const pagesAfter = await this.driver.listPages();
              if (finishLineage === undefined && pagesBefore !== undefined) {
                const beforeIds = new Set(pagesBefore.map((p) => p.handle.pageId));
                const afterIds = new Set(pagesAfter.map((p) => p.handle.pageId));
                receiptOpenedPages = pagesAfter
                  .filter((p) => !beforeIds.has(p.handle.pageId))
                  .map((p) =>
                    scrubLineageEntry({
                      contextId: p.handle.contextId,
                      pageId: p.handle.pageId,
                      docGen: p.handle.docGen,
                      url: p.url,
                      origin: p.origin,
                      openerPageId: p.openerPageId ?? handle.pageId,
                      triggeringActionId: callId,
                    }),
                  );
                receiptClosedPages = pagesBefore
                  .filter((p) => !afterIds.has(p.handle.pageId))
                  .map((p) =>
                    scrubLineageEntry({
                      contextId: p.handle.contextId,
                      pageId: p.handle.pageId,
                      docGen: p.handle.docGen,
                      url: p.url,
                      origin: p.origin,
                      openerPageId: p.openerPageId ?? null,
                      closed: true,
                    }),
                  );
              }
              const updated = pagesAfter.find((p) => p.handle.pageId === handle.pageId);
              if (updated !== undefined) {
                this.authority.updateHandleGeneration(
                  this.sessionId,
                  updated.handle.pageId,
                  updated.handle.docGen,
                  updated.origin,
                );
                receiptDocGen = updated.handle.docGen;
                this.disarmPreRevealFenceIfDocGone(updated.handle.pageId, updated.handle.docGen);
                const scrubbedUrl = scrubPlannerVisibleUrl(updated.url);
                let navCaptchaChallenge: LocalCaptchaVisionChallenge | undefined;
                if (typeof this.driver.attemptLocalCaptcha === "function") {
                  const captcha = await this.driver.attemptLocalCaptcha(updated.handle, {
                    screenshotsBlocked: this.restrictedFenceActive,
                  });
                  if (captcha.status === "vision_challenge") {
                    navCaptchaChallenge = scrubCaptchaVisionChallenge(captcha.challenge);
                  }
                  if (captcha.status === "needs_owner_action") {
                    const frameHost = scrubHostFromUrl(captcha.frameUrl);
                    const escalation = await this.escalateCaptchaOwnerAction(
                      updated.handle,
                      {
                        kind: captcha.kind,
                        reason: captcha.reason,
                        pageUrl: updated.url,
                        frameUrl: captcha.frameUrl,
                        attempts: captcha.attempts,
                        ...(captcha.detail !== undefined ? { detail: captcha.detail } : {}),
                      },
                      signal,
                    );
                    return {
                      __needsOwnerAction: true as const,
                      status: "needs_owner_action" as const,
                      reason: captcha.reason,
                      kind: captcha.kind,
                      ...(captcha.detail !== undefined ? { detail: captcha.detail } : {}),
                      attempts: captcha.attempts,
                      frameUrl: scrubPlannerVisibleUrl(captcha.frameUrl, true),
                      ...(frameHost !== undefined ? { frameHost } : {}),
                      contextId: updated.handle.contextId,
                      pageId: updated.handle.pageId,
                      docGen: updated.handle.docGen,
                      url: scrubbedUrl,
                      origin: updated.origin,
                      ...escalation,
                    };
                  }
                }
                return {
                  contextId: updated.handle.contextId,
                  pageId: updated.handle.pageId,
                  docGen: updated.handle.docGen,
                  url: scrubbedUrl,
                  origin: updated.origin,
                  openerPageId: receiptOpenerPageId,
                  triggeringActionId: callId,
                  openedPages: receiptOpenedPages ?? [],
                  closedPages: receiptClosedPages ?? [],
                  ...(navCaptchaChallenge !== undefined
                    ? { captchaVisionChallenge: navCaptchaChallenge }
                    : {}),
                };
              }
              receiptDocGen = handle.docGen;
              return {
                navigated: true,
                openerPageId: receiptOpenerPageId,
                triggeringActionId: callId,
                openedPages: receiptOpenedPages ?? [],
                closedPages: receiptClosedPages ?? [],
              };
            },
            { serialize: true, signal: callSignal },
          );
          if (
            result !== null &&
            typeof result === "object" &&
            (result as { __needsOwnerAction?: boolean }).__needsOwnerAction === true
          ) {
            const ownerAction = result as {
              status: "needs_owner_action";
              reason: string;
              kind: string;
              detail?: string;
              attempts: number;
              frameUrl: string;
              frameHost?: string;
              contextId: string;
              pageId: string;
              docGen: number;
              url: string;
              origin: string;
              shareUrl?: string;
              expiresAt?: string;
            };
            const receipt = recordReceipt("needs_owner_action", {
              code: "needs_owner_action",
              reason: ownerAction.reason,
              message: ownerAction.reason,
              kind: ownerAction.kind,
              ...(ownerAction.detail !== undefined ? { detail: ownerAction.detail } : {}),
              ...(ownerAction.frameHost !== undefined ? { frameHost: ownerAction.frameHost } : {}),
              ...(ownerAction.shareUrl !== undefined ? { shareUrl: ownerAction.shareUrl } : {}),
            });
            const payload = this.authority.ceremonyGate.scrubValue({
              status: "needs_owner_action" as const,
              reason: ownerAction.reason,
              kind: ownerAction.kind,
              ...(ownerAction.detail !== undefined ? { detail: ownerAction.detail } : {}),
              attempts: ownerAction.attempts,
              frameUrl: ownerAction.frameUrl,
              ...(ownerAction.frameHost !== undefined ? { frameHost: ownerAction.frameHost } : {}),
              contextId: ownerAction.contextId,
              pageId: ownerAction.pageId,
              docGen: ownerAction.docGen,
              url: ownerAction.url,
              origin: ownerAction.origin,
              ...(ownerAction.shareUrl !== undefined
                ? { shareUrl: ownerAction.shareUrl, expiresAt: ownerAction.expiresAt }
                : {}),
              receiptId: receipt.callId,
            });
            return { ok: true, result: payload, receipt };
          }
          break;
        }

        case "page.click": {
          const parsed = clickSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              receiptOpenerPageId = handle.pageId;
              receiptTriggeringActionId = callId;
              const armedFenceEpoch =
                parsed.preRevealFence !== undefined && parsed.preRevealFence !== false
                  ? await this.armPreRevealFence(
                      parsed.preRevealFence,
                      {
                        pageId: handle.pageId,
                        docGen: handle.docGen,
                        handle,
                      },
                      "click",
                    )
                  : null;
              const target = normalizeTarget(parsed.target);
              const pagesBefore =
                this.driver.beginActionLineage === undefined
                  ? await this.driver.listPages()
                  : undefined;
              const finishLineage = this.driver.beginActionLineage?.(callId, handle.pageId, {
                awaitInputDispatch: true,
              });
              try {
                await this.runAgentBrowserAction(
                  () =>
                    this.driver.click({ ...target, method: parsed.method as ClickMethod }, handle),
                  signal,
                );
                // Allow a brief tick for synchronous/microtask popups or fast-closing OAuth callbacks
                // triggered by the click to emit Target.attachedToTarget / Target.targetDestroyed,
                // then settle any user-gesture Page.windowOpen still awaiting URL correlation.
                if (finishLineage !== undefined) {
                  await new Promise<void>((r) => setTimeout(r, 40));
                  await this.driver.waitForPendingActionLineage?.(callId, 250);
                }
              } finally {
                if (finishLineage !== undefined) {
                  const delta: ActionTabLineageDelta = finishLineage();
                  receiptOpenedPages = delta.openedPages.map(scrubLineageEntry);
                  receiptClosedPages = delta.closedPages.map(scrubLineageEntry);
                }
              }
              this.authority.ceremonyGate.assertCeremonyEpochUnchanged(
                epochBefore,
                "page.click",
              );
              const pagesAfter = await this.driver.listPages();
              if (finishLineage === undefined && pagesBefore !== undefined) {
                const beforeIds = new Set(pagesBefore.map((p) => p.handle.pageId));
                const afterIds = new Set(pagesAfter.map((p) => p.handle.pageId));
                receiptOpenedPages = pagesAfter
                  .filter((p) => !beforeIds.has(p.handle.pageId))
                  .map((p) =>
                    scrubLineageEntry({
                      contextId: p.handle.contextId,
                      pageId: p.handle.pageId,
                      docGen: p.handle.docGen,
                      url: p.url,
                      origin: p.origin,
                      openerPageId: p.openerPageId ?? handle.pageId,
                      triggeringActionId: callId,
                    }),
                  );
                receiptClosedPages = pagesBefore
                  .filter((p) => !afterIds.has(p.handle.pageId))
                  .map((p) =>
                    scrubLineageEntry({
                      contextId: p.handle.contextId,
                      pageId: p.handle.pageId,
                      docGen: p.handle.docGen,
                      url: p.url,
                      origin: p.origin,
                      openerPageId: p.openerPageId ?? null,
                      closed: true,
                    }),
                  );
              }
              const live = pagesAfter.find((p) => p.handle.pageId === handle.pageId);
              let navigated = false;
              if (live !== undefined) {
                if (live.handle.docGen !== handle.docGen) {
                  navigated = true;
                  this.authority.updateHandleGeneration(
                    this.sessionId,
                    live.handle.pageId,
                    live.handle.docGen,
                    live.origin,
                  );
                  receiptDocGen = live.handle.docGen;
                  if (armedFenceEpoch !== null) {
                    const armedFence = this.activeRevealFences.get(armedFenceEpoch);
                    if (armedFence !== undefined) {
                      armedFence.pageId = live.handle.pageId;
                      armedFence.docGen = live.handle.docGen;
                    }
                  }
                  // Always retire older fences bound to the departed document generation,
                  // while preserving any fence newly armed for the navigated document.
                  this.disarmPreRevealFenceIfDocGone(live.handle.pageId, live.handle.docGen);
                }
                let clickCaptchaChallenge: LocalCaptchaVisionChallenge | undefined;
                if (typeof this.driver.attemptLocalCaptcha === "function") {
                  const captcha = await this.driver.attemptLocalCaptcha(live.handle, {
                    screenshotsBlocked: this.restrictedFenceActive,
                    lastClick: target,
                  });
                  if (captcha.status === "vision_challenge") {
                    clickCaptchaChallenge = scrubCaptchaVisionChallenge(captcha.challenge);
                  }
                  if (captcha.status === "needs_owner_action") {
                    const frameHost = scrubHostFromUrl(captcha.frameUrl);
                    const escalation = await this.escalateCaptchaOwnerAction(
                      live.handle,
                      {
                        kind: captcha.kind,
                        reason: captcha.reason,
                        pageUrl: live.url,
                        frameUrl: captcha.frameUrl,
                        attempts: captcha.attempts,
                        ...(captcha.detail !== undefined ? { detail: captcha.detail } : {}),
                      },
                      signal,
                    );
                    return {
                      __needsOwnerAction: true as const,
                      status: "needs_owner_action" as const,
                      reason: captcha.reason,
                      kind: captcha.kind,
                      ...(captcha.detail !== undefined ? { detail: captcha.detail } : {}),
                      attempts: captcha.attempts,
                      frameUrl: scrubPlannerVisibleUrl(captcha.frameUrl, true),
                      ...(frameHost !== undefined ? { frameHost } : {}),
                      contextId: live.handle.contextId,
                      pageId: live.handle.pageId,
                      docGen: live.handle.docGen,
                      url: scrubPlannerVisibleUrl(live.url),
                      origin: live.origin,
                      ...escalation,
                    };
                  }
                }
                return {
                  clicked: true,
                  ...(navigated
                    ? {
                        navigated: true,
                        docGen: live.handle.docGen,
                        url: scrubPlannerVisibleUrl(live.url),
                        origin: live.origin,
                      }
                    : {}),
                  openerPageId: receiptOpenerPageId,
                  triggeringActionId: callId,
                  openedPages: receiptOpenedPages ?? [],
                  closedPages: receiptClosedPages ?? [],
                  ...(clickCaptchaChallenge !== undefined
                    ? { captchaVisionChallenge: clickCaptchaChallenge }
                    : {}),
                };
              }
              this.disarmPreRevealFenceIfDocGone(handle.pageId);
              return {
                clicked: true,
                pageClosed: true,
                openerPageId: receiptOpenerPageId,
                triggeringActionId: callId,
                openedPages: receiptOpenedPages ?? [],
                closedPages: receiptClosedPages ?? [],
              };
            },
            { serialize: true, signal: callSignal },
          );
          if (
            result !== null &&
            typeof result === "object" &&
            (result as { __needsOwnerAction?: boolean }).__needsOwnerAction === true
          ) {
            const ownerAction = result as {
              status: "needs_owner_action";
              reason: string;
              kind: string;
              detail?: string;
              attempts: number;
              frameUrl: string;
              frameHost?: string;
              contextId: string;
              pageId: string;
              docGen: number;
              url: string;
              origin: string;
              shareUrl?: string;
              expiresAt?: string;
            };
            const receipt = recordReceipt("needs_owner_action", {
              code: "needs_owner_action",
              reason: ownerAction.reason,
              message: ownerAction.reason,
              kind: ownerAction.kind,
              ...(ownerAction.detail !== undefined ? { detail: ownerAction.detail } : {}),
              ...(ownerAction.frameHost !== undefined ? { frameHost: ownerAction.frameHost } : {}),
              ...(ownerAction.shareUrl !== undefined ? { shareUrl: ownerAction.shareUrl } : {}),
            });
            const payload = this.authority.ceremonyGate.scrubValue({
              status: "needs_owner_action" as const,
              reason: ownerAction.reason,
              kind: ownerAction.kind,
              ...(ownerAction.detail !== undefined ? { detail: ownerAction.detail } : {}),
              attempts: ownerAction.attempts,
              frameUrl: ownerAction.frameUrl,
              ...(ownerAction.frameHost !== undefined ? { frameHost: ownerAction.frameHost } : {}),
              contextId: ownerAction.contextId,
              pageId: ownerAction.pageId,
              docGen: ownerAction.docGen,
              url: ownerAction.url,
              origin: ownerAction.origin,
              ...(ownerAction.shareUrl !== undefined
                ? { shareUrl: ownerAction.shareUrl, expiresAt: ownerAction.expiresAt }
                : {}),
              openerPageId: receiptOpenerPageId,
              triggeringActionId: callId,
              openedPages: receiptOpenedPages ?? [],
              closedPages: receiptClosedPages ?? [],
              receiptId: receipt.callId,
            });
            return { ok: true, result: payload, receipt };
          }
          break;
        }

        case "page.type": {
          const parsed = typeSchema.parse(rawParams);
          if (containsForbiddenCardToken(parsed.text)) {
            throw new BrokerRefusal(
              "forbidden_card_token",
              "Per-digit and raw card tokens ({{pan:N}}, {{cvv:N}}) are disallowed in vNext REPL; use vault.pay()",
            );
          }
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const target = normalizeTarget(parsed.target);
              await this.runAgentBrowserAction(
                () => this.driver.type(target, parsed.text, parsed.sealed, handle),
                signal,
              );
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { typed: true };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.fillIdentity": {
          const parsed = fillIdentitySchema.parse(rawParams);
          if (parsed.value !== undefined && containsForbiddenCardToken(parsed.value)) {
            throw new BrokerRefusal(
              "forbidden_card_token",
              "Per-digit and raw card tokens ({{pan:N}}, {{cvv:N}}) are disallowed in vNext REPL; use vault.pay()",
            );
          }
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              let value: string;
              let source: "caller" | "google_profile";
              if (parsed.value !== undefined) {
                value = parsed.value;
                source = "caller";
              } else {
                const lookup: GoogleProfileLookup =
                  this.googleProfile === undefined ||
                  handle.contextId !== this.googleProfile.contextId
                    ? { status: "unavailable", reason: "ephemeral_context" }
                    : await this.googleProfile.resolve(
                        parsed.account !== undefined ? { account: parsed.account } : {},
                        signal,
                      );
                this.assertNotFenced(signal);
                const outcome = googleIdentityFillOutcome(lookup, parsed.field);
                if (outcome.kind === "needs_value") {
                  return { status: "needs_value", field: parsed.field, reason: outcome.reason };
                }
                value = outcome.value;
                source = "google_profile";
                // Scrub the value from later observe/evaluate output and
                // errors, as for vault secrets (values under 3 characters are not
                // registered; the catch below still redacts them from errors).
                this.authority.ceremonyGate.registerSecretMarker(value);
              }
              const target = normalizeTarget(parsed.target);
              try {
                await this.runAgentBrowserAction(async () => {
                  if (parsed.select === true) {
                    await this.driver.select(target, value, handle);
                  } else {
                    await this.driver.type(target, value, false, handle);
                  }
                }, signal);
              } catch (err) {
                // Never let a profile value escape through an error message.
                if (
                  source === "google_profile" &&
                  err instanceof Error &&
                  err.message.includes(value)
                ) {
                  const redacted = err.message.split(value).join("[redacted]");
                  throw err instanceof BrokerRefusal
                    ? new BrokerRefusal(err.code, redacted)
                    : new Error(redacted);
                }
                throw err;
              }
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { status: "filled", field: parsed.field, source };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.select": {
          const parsed = selectSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const selected = await this.runAgentBrowserAction(
                () =>
                  this.driver.select(
                    normalizeTarget(parsed.target),
                    parsed.optionMatcher,
                    handle,
                  ),
                signal,
              );
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { selected: this.authority.ceremonyGate.scrubValue(selected) };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.press": {
          const parsed = pressSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              await this.runAgentBrowserAction(() => this.driver.press(parsed.key, handle), signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { pressed: parsed.key };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.scroll": {
          const parsed = scrollSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              await this.runAgentBrowserAction(
                () =>
                  this.driver.scroll(
                    parsed.direction,
                    handle,
                    parsed.target !== undefined ? normalizeTarget(parsed.target) : undefined,
                  ),
                signal,
              );
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { scrolled: parsed.direction };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.screenshot": {
          const parsed = screenshotSchema.parse(rawParams);
          if (this.isHumanControlActive()) {
            result = { status: "human_control" as const, control: "human" as const };
            break;
          }
          if (parsed.restricted === true || this.restrictedFenceActive) {
            throw new BrokerRefusal(
              "restricted_mode_active",
              "Screenshots are suppressed while restricted observe mode is active",
            );
          }
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              const humanEpochBefore = this.humanControlEpoch;
              this.assertNotFenced(signal);
              if (this.isHumanControlActive()) {
                return { status: "human_control" as const, control: "human" as const };
              }
              if (this.restrictedFenceActive) {
                throw new BrokerRefusal(
                  "restricted_mode_active",
                  "Screenshots are suppressed while restricted observe mode is active",
                );
              }
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const image = await this.driver.screenshot(handle);
              this.assertNotFenced(signal);
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              if (this.restrictedFenceActive) {
                throw new BrokerRefusal(
                  "restricted_mode_active",
                  "Screenshots are suppressed while restricted observe mode is active",
                );
              }
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              return { image: this.authority.ceremonyGate.scrubValue(image) };
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.observe": {
          const parsed = observeSchema.parse(rawParams);
          if (this.isHumanControlActive()) {
            result = { status: "human_control" as const, control: "human" as const };
            break;
          }
          const willArmFence =
            parsed.preRevealFence !== undefined && parsed.preRevealFence !== false;
          const isRestricted = parsed.restricted === true || willArmFence || this.restrictedFenceActive;
          if (isRestricted && parsed.mode === "full") {
            throw new BrokerRefusal(
              "restricted_observe_blocks_full",
              'mode "full" is disallowed when restricted observe is active',
            );
          }
          const effectiveMode = parsed.mode ?? "ax";
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              const humanEpochBefore = this.humanControlEpoch;
              this.assertNotFenced(signal);
              if (this.isHumanControlActive()) {
                return { status: "human_control" as const, control: "human" as const };
              }
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              if (willArmFence && parsed.preRevealFence !== undefined && parsed.preRevealFence !== false) {
                await this.armPreRevealFence(
                  parsed.preRevealFence,
                  {
                    pageId: handle.pageId,
                    docGen: handle.docGen,
                    handle,
                  },
                  "observe",
                );
              }
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              // A checkbox widget can render after the landing navigation, so
              // observe retries it too.
              let captchaOwnerAction: Record<string, unknown> | undefined;
              if (!isRestricted && typeof this.driver.attemptLocalCaptcha === "function") {
                const frames = await this.driver.listFrames(handle).catch(() => []);
                if (detectTier1CaptchaWidgets(frames).checkboxWidgets.length > 0) {
                  const captcha = await this.driver
                    .attemptLocalCaptcha(handle, { screenshotsBlocked: false })
                    .catch(() => undefined);
                  this.assertNotFenced(signal);
                  const escalationKey = `${handle.pageId}:${String(handle.docGen)}`;
                  if (captcha?.status === "needs_owner_action" && !this.observeCaptchaEscalations.has(escalationKey)) {
                    this.observeCaptchaEscalations.add(escalationKey);
                    const frameHost = scrubHostFromUrl(captcha.frameUrl);
                    const escalation = await this.escalateCaptchaOwnerAction(
                      handle,
                      {
                        kind: captcha.kind,
                        reason: captcha.reason,
                        pageUrl: pageInfo.url,
                        frameUrl: captcha.frameUrl,
                        attempts: captcha.attempts,
                        ...(captcha.detail !== undefined ? { detail: captcha.detail } : {}),
                      },
                      signal,
                    );
                    captchaOwnerAction = {
                      status: "needs_owner_action",
                      reason: captcha.reason,
                      kind: captcha.kind,
                      ...(captcha.detail !== undefined ? { detail: captcha.detail } : {}),
                      attempts: captcha.attempts,
                      ...(frameHost !== undefined ? { frameHost } : {}),
                      ...escalation,
                    };
                  }
                }
              }
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              const effectiveRestricted = isRestricted || this.restrictedFenceActive;
              if (effectiveRestricted && effectiveMode === "full") {
                throw new BrokerRefusal(
                  "restricted_observe_blocks_full",
                  'mode "full" is disallowed when restricted observe is active',
                );
              }
              const hasExtendedOptions =
                effectiveRestricted ||
                parsed.maxFieldBytes !== undefined ||
                parsed.maxTotalBytes !== undefined ||
                parsed.maxElements !== undefined;
              const observeOpts: ObserveOptions = {
                ...(parsed.settlePage !== undefined ? { settlePage: parsed.settlePage } : {}),
                mode: effectiveMode,
                ...(effectiveRestricted ? { restricted: true } : {}),
                ...(parsed.maxFieldBytes !== undefined
                  ? { maxFieldBytes: parsed.maxFieldBytes }
                  : {}),
                ...(parsed.maxTotalBytes !== undefined
                  ? { maxTotalBytes: parsed.maxTotalBytes }
                  : {}),
                ...(parsed.maxElements !== undefined ? { maxElements: parsed.maxElements } : {}),
              };
              const rawCapture = hasExtendedOptions
                ? await this.driver.observe(handle, observeOpts)
                : await this.driver.observe(handle, parsed.settlePage, effectiveMode);
              this.assertNotFenced(signal);
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              // URL and title are re-read live so callers see the current document
              // title and full URL. The refresh runs BEFORE the final delivery
              // validation: a fence armed or a navigation committed while it is
              // pending is caught below, and nothing after that point awaits.
              let liveInfo = pageInfo;
              if (!effectiveRestricted && typeof this.driver.refreshPageInfo === "function") {
                const refreshed = await this.driver.refreshPageInfo(handle).catch(() => null);
                this.assertNotFenced(signal);
                if (
                  refreshed !== null &&
                  refreshed.origin === pageInfo.origin &&
                  refreshed.handle.docGen === handle.docGen
                ) {
                  liveInfo = refreshed;
                }
              }
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              if (this.isHumanControlActive() || this.humanControlEpoch !== humanEpochBefore) {
                return { status: "human_control" as const, control: "human" as const };
              }
              const finalRestricted = effectiveRestricted || this.restrictedFenceActive;
              const capture = finalRestricted ? stripRestrictedCapture(rawCapture) : rawCapture;
              if (capture.truncated === true) {
                receiptOutputTruncated = true;
              }
              // Page scope metadata so callers can pass it straight to
              // vault.captureFromPage without a separate page.handle() call.
              // Restricted observes (including a fence armed mid-call) never
              // expose the full URL or the title.
              const pageMeta = {
                contextId: handle.contextId,
                pageId: handle.pageId,
                docGen: handle.docGen,
                origin: pageInfo.origin,
                ...(finalRestricted
                  ? { url: pageInfo.origin }
                  : {
                      url: liveInfo.url,
                      ...(liveInfo.title !== undefined ? { title: liveInfo.title } : {}),
                    }),
              };
              const scrubbed = this.authority.ceremonyGate.scrubValue({
                ...capture,
                ...pageMeta,
                ...(captchaOwnerAction !== undefined ? { captchaOwnerAction } : {}),
              });
              if (!finalRestricted) {
                this.maybeNotifyGoogleChallenge(
                  liveInfo.url,
                  liveInfo.title,
                  rawCapture,
                  handle,
                  callSignal,
                );
              }
              if (effectiveMode === "ax") {
                const budget = parsed.maxTotalBytes ?? DEFAULT_AX_MAX_TOTAL_BYTES_RPC;
                const serializedBytes = Buffer.byteLength(JSON.stringify(scrubbed), "utf8");
                if (serializedBytes > budget) {
                  receiptOutputTruncated = true;
                  return { ...scrubbed, truncated: true };
                }
              }
              return scrubbed;
            },
            { serialize: false, signal: callSignal },
          );
          if (
            result !== null &&
            typeof result === "object" &&
            typeof (result as { captchaOwnerAction?: unknown }).captchaOwnerAction === "object" &&
            (result as { captchaOwnerAction?: { status?: unknown } | null }).captchaOwnerAction
              ?.status === "needs_owner_action"
          ) {
            const ownerAction = (
              result as {
                captchaOwnerAction: {
                  status: "needs_owner_action";
                  reason: string;
                  kind?: string;
                  detail?: string;
                  frameHost?: string;
                  shareUrl?: string;
                };
              }
            ).captchaOwnerAction;
            const receipt = recordReceipt("needs_owner_action", {
              code: "needs_owner_action",
              reason: ownerAction.reason,
              message: ownerAction.reason,
              ...(ownerAction.kind !== undefined ? { kind: ownerAction.kind } : {}),
              ...(ownerAction.detail !== undefined ? { detail: ownerAction.detail } : {}),
              ...(ownerAction.frameHost !== undefined ? { frameHost: ownerAction.frameHost } : {}),
              ...(ownerAction.shareUrl !== undefined ? { shareUrl: ownerAction.shareUrl } : {}),
            });
            return { ok: true, result, receipt };
          }
          break;
        }

        case "page.frames": {
          const parsed = framesSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const frames = await this.driver.listFrames(handle);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              if (this.restrictedFenceActive) {
                return frames.map((f) => ({ ...f, frameUrl: f.frameOrigin }));
              }
              return frames;
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.evaluate": {
          const parsed = evaluateSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const evalResult = await this.runAgentBrowserAction(
                () => this.driver.evaluate(handle, parsed.expression),
                signal,
              );
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return this.authority.ceremonyGate.scrubValue(evalResult);
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.frame.evaluate": {
          const parsed = frameEvaluateSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const frameInfo = await this.driver.resolveFrameInfo(handle, {
                ...(parsed.frame.frameId !== undefined ? { frameId: parsed.frame.frameId } : {}),
                ...(parsed.frame.framePath !== undefined
                  ? { framePath: parsed.frame.framePath }
                  : {}),
              });
              this.assertNotFenced(signal);
              if (frameInfo === null) {
                throw new BrokerRefusal("frame_not_found", "Target frame is detached or unknown");
              }
              assertSameOriginEvaluate(pageInfo.origin, frameInfo.frameOrigin);
              if (frameInfo.isCrossOrigin) {
                throw new BrokerRefusal(
                  "cross_origin_frame_evaluate_blocked",
                  `Cross-origin frame.evaluate is unconditionally blocked (frame=${frameInfo.frameOrigin})`,
                );
              }
              const evalResult = await this.runAgentBrowserAction(
                () => this.driver.evaluateInFrame(handle, frameInfo, parsed.expression),
                signal,
              );
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return this.authority.ceremonyGate.scrubValue(evalResult);
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.share": {
          const parsed = pageShareSchema.parse(rawParams);
          this.authority.ceremonyGate.assertNoActiveCeremony("page.share");
          if (this.liveShare === undefined) {
            throw new BrokerRefusal(
              "live_share_unavailable",
              "Live browser share is not configured on this broker session",
            );
          }
          const shareOut = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.authority.ceremonyGate.assertNoActiveCeremony("page.share");
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const trimmed = parsed.reason?.trim();
              const realOrigin =
                pageInfo.origin && pageInfo.origin.length > 0
                  ? pageInfo.origin
                  : (() => {
                      try {
                        return new URL(pageInfo.url).origin;
                      } catch {
                        return "";
                      }
                    })();
              const serviceName = (() => {
                try {
                  return new URL(realOrigin).hostname;
                } catch {
                  return realOrigin;
                }
              })();
              const startOwnerShare = (): Promise<LiveShareStarted> =>
                this.startLiveShareForPage(handle, {
                  pinId: `share:${handle.pageId}:${callId}`,
                  ...(trimmed !== undefined && trimmed.length > 0 ? { reason: trimmed } : {}),
                  ...(parsed.foreground === true ? { foreground: true } : {}),
                  ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
                  epochBefore,
                  signal,
                });

              let shared: LiveShareStarted;
              let takeoverRelay: ReplHumanTakeoverNotifyResult | undefined;
              let waitForCompletion: ((waitSignal?: AbortSignal) => Promise<void>) | undefined;
              let shareEnded = false;
              let coalescedEnded = false;
              const isolatedContextId =
                this.ephemeralContextReaper.has(handle.contextId) ||
                this.isolatedContextIds.has(handle.contextId)
                  ? handle.contextId
                  : undefined;
              if (
                this.acquireCoordinatedTakeover !== undefined &&
                realOrigin.length > 0 &&
                parsed.mode !== "watch"
              ) {
                const coordinated = await this.acquireCoordinatedTakeover(
                  {
                    sessionId: this.sessionId,
                    realOrigin,
                    service: serviceName,
                    ...(trimmed !== undefined && trimmed.length > 0
                      ? { quotedReason: trimmed }
                      : {}),
                    notifyChannel: parsed.notify ?? "none",
                    ...(isolatedContextId !== undefined ? { isolatedContextId } : {}),
                    startShare: startOwnerShare,
                  },
                  signal,
                );
                shared = coordinated.share;
                waitForCompletion = coordinated.waitForCompletion;
                if (coordinated.ended === true) {
                  shareEnded = true;
                  coalescedEnded = coordinated.coalesced;
                } else if (
                  coordinated.attemptId !== undefined &&
                  coordinated.relayUrl !== undefined
                ) {
                  takeoverRelay = {
                    attemptId: coordinated.attemptId,
                    relayUrl: coordinated.relayUrl,
                    coalesced: coordinated.coalesced,
                    sent: coordinated.sent,
                    expiresAt: coordinated.expiresAt,
                    waitForCompletion: coordinated.waitForCompletion,
                  };
                  if (
                    this.currentShare !== undefined &&
                    this.currentShare.url === shared.url
                  ) {
                    this.currentShare.publicUrl = coordinated.relayUrl;
                  }
                } else if (coordinated.coalesced) {
                  takeoverRelay = {
                    attemptId: "",
                    relayUrl: shared.url,
                    coalesced: true,
                    sent: false,
                    expiresAt: coordinated.expiresAt,
                    waitForCompletion: coordinated.waitForCompletion,
                  };
                }
              } else {
                shared = await startOwnerShare();
                if (
                  parsed.notify !== undefined &&
                  parsed.notify !== "none" &&
                  this.notifyHumanTakeover !== undefined &&
                  realOrigin.length > 0
                ) {
                  takeoverRelay = await this.notifyHumanTakeover(
                    {
                      sessionId: this.sessionId,
                      realOrigin,
                      service: serviceName,
                      upstreamTicketUrl: shared.url,
                      expiresAt: shared.expiresAt,
                      ...(trimmed !== undefined && trimmed.length > 0
                        ? { quotedReason: trimmed }
                        : {}),
                      notifyChannel: parsed.notify,
                    },
                    signal,
                  );
                  waitForCompletion = takeoverRelay?.waitForCompletion;
                  if (
                    takeoverRelay !== undefined &&
                    this.currentShare !== undefined &&
                    this.currentShare.url === shared.url
                  ) {
                    this.currentShare.publicUrl = takeoverRelay.relayUrl;
                  }
                }
              }
              return { handle, shared, takeoverRelay, waitForCompletion, shareEnded, coalescedEnded };
            },
            { serialize: true, signal: callSignal },
          );
          const trimmedReason = parsed.reason?.trim();
          const reason =
            trimmedReason !== undefined && trimmedReason.length > 0
              ? trimmedReason
              : "owner_action_required";
          if (shareOut.shareEnded) {
            const receipt = recordReceipt("ok", {
              reason: "share_ended",
            });
            const payload = this.authority.ceremonyGate.scrubValue({
              status: "share_ended" as const,
              ended: true,
              reason,
              control: "agent" as const,
              coalesced: shareOut.coalescedEnded,
              notified: false,
              handbackCompleted: true,
              contextId: shareOut.handle.contextId,
              pageId: shareOut.handle.pageId,
              docGen: shareOut.handle.docGen,
              receiptId: receipt.callId,
            });
            return { ok: true, result: payload, receipt };
          }
          let handbackCompleted = false;
          if (parsed.waitForHandback === true && shareOut.waitForCompletion !== undefined) {
            try {
              await shareOut.waitForCompletion(callSignal);
              handbackCompleted = true;
            } catch (error) {
              if (error instanceof BrokerRefusal) throw error;
              throw new BrokerRefusal(
                "cancelled",
                "Waiting for takeover handback was cancelled",
              );
            }
          }
          const receipt = recordReceipt("needs_owner_action", {
            code: "needs_owner_action",
            message: reason,
            reason,
            shareUrl: shareOut.takeoverRelay?.relayUrl ?? shareOut.shared.url,
          });
          const payload = this.authority.ceremonyGate.scrubValue({
            status: "needs_owner_action" as const,
            reason,
            shareUrl: shareOut.shared.url,
            url: shareOut.shared.url,
            expiresAt: shareOut.shared.expiresAt,
            control: shareOut.shared.control,
            ...(shareOut.takeoverRelay !== undefined
              ? {
                  ...(shareOut.takeoverRelay.attemptId.length > 0
                    ? {
                        relayUrl: shareOut.takeoverRelay.relayUrl,
                        attemptId: shareOut.takeoverRelay.attemptId,
                      }
                    : {}),
                  coalesced: shareOut.takeoverRelay.coalesced,
                  notified: shareOut.takeoverRelay.sent,
                }
              : {}),
            ...(handbackCompleted ? { handbackCompleted: true } : {}),
            ...(shareOut.shared.foreground !== undefined
              ? { foreground: shareOut.shared.foreground }
              : {}),
            contextId: shareOut.handle.contextId,
            pageId: shareOut.handle.pageId,
            docGen: shareOut.handle.docGen,
            receiptId: receipt.callId,
          });
          return { ok: true, result: payload, receipt };
        }

        case "page.stopShare": {
          const parsed = pageStopShareSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              let resolvedHandle:
                | (PageHandle & { readonly docGen: DocumentGeneration })
                | undefined;
              if (parsed.pageId !== undefined || parsed.contextId !== undefined) {
                const resolved = await this.resolveAndBindPage(parsed, {
                  touchEphemeral: false,
                }).catch(() => undefined);
                resolvedHandle = resolved?.handle;
                if (resolvedHandle !== undefined) {
                  receiptContextId = resolvedHandle.contextId;
                  receiptPageId = resolvedHandle.pageId;
                  receiptDocGen = resolvedHandle.docGen;
                }
              }
              await this.liveShare?.stopShare(
                resolvedHandle !== undefined ? { handle: resolvedHandle } : undefined,
              );
              await Promise.resolve(this.onShareStopped?.()).catch(() => undefined);
              this.releaseAllSharePins();
              return {
                stopped: true,
                ...(resolvedHandle !== undefined
                  ? { contextId: resolvedHandle.contextId, pageId: resolvedHandle.pageId }
                  : {}),
              };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.shareStatus": {
          const live =
            this.liveShare?.isShareLive !== undefined
              ? this.liveShare.isShareLive()
              : this.shareActive;
          // Report which link is live so callers can tell a replaced share's
          // dead link from the current one.
          const liveUrl = live
            ? (this.currentShare?.publicUrl ?? this.currentShare?.url)
            : undefined;
          result = { active: live, ...(liveUrl !== undefined ? { shareUrl: liveUrl } : {}) };
          break;
        }

        case "page.dialogs": {
          const parsed = dialogsSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const { handle } = await this.resolveAndBindPage(parsed);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const dialogs =
                typeof this.driver.listPendingDialogs === "function"
                  ? await this.driver.listPendingDialogs(handle)
                  : [];
              return { dialogs: this.authority.ceremonyGate.scrubValue(dialogs) };
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.answerDialog": {
          const parsed = answerDialogSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              this.assertAgentCanMutate("page.answerDialog");
              const { handle } = await this.resolveAndBindPage(parsed);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              if (typeof this.driver.answerPendingDialog !== "function") {
                throw new BrokerRefusal(
                  "native_dialog_unsupported",
                  "Driver does not support answering native dialogs",
                );
              }
              return await this.runAgentBrowserAction(
                () =>
                  this.driver.answerPendingDialog!(handle, parsed.action, {
                    ...(parsed.dialogId !== undefined ? { dialogId: parsed.dialogId } : {}),
                    ...(parsed.promptText !== undefined ? { promptText: parsed.promptText } : {}),
                  }),
                signal,
              );
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "vault.list": {
          const parsed = vaultListSchema.parse(rawParams);
          const targetProvider =
            parsed.provider !== undefined ? assertVaultProviderId(parsed.provider) : "squire";
          if (parsed.account !== undefined) {
            assertValidVaultSelectors(targetProvider, { account: parsed.account });
          }
          result = await this.vault.list({
            ...(parsed.service !== undefined ? { service: parsed.service } : {}),
            ...(parsed.origin !== undefined ? { origin: parsed.origin } : {}),
            ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
            ...(parsed.account !== undefined ? { account: parsed.account } : {}),
            signal: callSignal,
          });
          break;
        }

        case "vault.cards": {
          result = await this.vault.cards();
          break;
        }

        case "vault.login": {
          this.assertVaultFillAllowedDuringShare("vault.login");
          const parsed = vaultLoginSchema.parse(rawParams);
          const targetProvider = resolveTargetProvider({
            provider: parsed.provider,
            ref: parsed.credentialId,
          });
          assertValidVaultSelectors(targetProvider, {
            ref: parsed.credentialId,
            account: parsed.account,
          });
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          if (parsed.approvalId !== undefined) receiptApprovalId = parsed.approvalId;
          if (parsed.submitIntentId !== undefined) receiptSubmitIntentId = parsed.submitIntentId;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            frameId: parsed.frameId,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });

          const rawUsernameTarget =
            parsed.fields.usernameTarget !== undefined
              ? normalizeTarget(parsed.fields.usernameTarget)
              : undefined;
          const rawPasswordTarget = normalizeTarget(parsed.fields.passwordTarget);
          const rawSubmitTarget =
            parsed.fields.submitTarget !== undefined
              ? normalizeTarget(parsed.fields.submitTarget)
              : undefined;

          // Validate EVERY field/submit target (including stored frames behind opaque refs) BEFORE filling!
          const usernameTarget =
            rawUsernameTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "usernameTarget",
                  rawUsernameTarget,
                  recipient,
                )
              : undefined;
          const passwordTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "passwordTarget",
            rawPasswordTarget,
            recipient,
          );
          const submitTarget =
            rawSubmitTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "submitTarget",
                  rawSubmitTarget,
                  recipient,
                )
              : undefined;
          this.assertNotFenced(callSignal);

          const unpinLoginCeremony = this.pinAll("ceremony", handle.contextId, `login:${callId}`);
          try {
            result = await this.authority.runExclusiveCeremony(
              {
                principal: this.principal,
                sessionId: this.sessionId,
                contextId: handle.contextId,
                pageId: handle.pageId,
                docGen: handle.docGen,
                kind: "login",
                ...(parsed.approvalId !== undefined ? { approvalId: parsed.approvalId } : {}),
              },
              async () => {
              this.assertNotFenced(callSignal);
              await this.stopActiveShareForCeremony();
              this.assertNotFenced(callSignal);
              const secret = await this.vault.resolveLoginSecret(
                parsed.credentialId,
                parsed.topOrigin,
                {
                  ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
                  ...(parsed.account !== undefined ? { account: parsed.account } : {}),
                  signal: callSignal,
                },
              );
              this.assertNotFenced(callSignal);
              if (secret === null) {
                throw new BrokerRefusal(
                  "credential_not_found",
                  `Credential ${parsed.credentialId} not available for origin ${parsed.topOrigin}`,
                );
              }
              this.authority.ceremonyGate.registerSecretMarker(secret.password);

              // Pin the original frameId once at ceremony start.
              const { liveFrame: initialFrame } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
              this.assertNotFenced(callSignal);

              if (this.journal !== undefined && parsed.approvalId !== undefined) {
                const verified = this.journal.verifyPendingApproval({
                  approvalId: parsed.approvalId,
                  kind: "login",
                  ...(parsed.submitIntentId !== undefined
                    ? { submitIntentId: parsed.submitIntentId }
                    : {}),
                  binding: {
                    principal: this.principal,
                    accountId: this.currentAccountId(),
                    contextId: handle.contextId,
                    pageId: handle.pageId,
                    docGen: handle.docGen,
                    topOrigin: pageInfo.origin,
                    recipientFrameOrigin: recipient.recipientFrameOrigin,
                    ...(initialFrame !== null ? { frameId: initialFrame.frameId } : {}),
                    frameDocGen: recipient.frameDocGen,
                  },
                });
                if (!verified.ok) {
                  receiptDispatchCount = verified.record?.dispatchCount ?? 0;
                  receiptReconciliationRequired = verified.reason === "outcome_unknown";
                  throw new BrokerRefusal(verified.reason, verified.message);
                }
              }

              let fieldsFilled = 0;
              if (usernameTarget !== undefined) {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinnedUsername = pinTargetToLiveFrame(usernameTarget, liveFrame, recipient);
                await this.driver.type(pinnedUsername, secret.username, false, handle);
                fieldsFilled += 1;
              }

              {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinnedPassword = pinTargetToLiveFrame(passwordTarget, liveFrame, recipient);
                await this.driver.type(pinnedPassword, secret.password, true, handle);
                fieldsFilled += 1;
              }

              let submitted = false;
              if (submitTarget !== undefined) {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinnedSubmit = pinTargetToLiveFrame(submitTarget, liveFrame, recipient);
                if (this.journal !== undefined && parsed.approvalId !== undefined) {
                  const submitIntentId = parsed.submitIntentId ?? `login_${randomUUID()}`;
                  receiptSubmitIntentId = submitIntentId;
                  const consumed = this.journal.consumeApprovalAndRecordIntent({
                    approvalId: parsed.approvalId,
                    kind: "login",
                    submitIntentId,
                    binding: {
                      principal: this.principal,
                      accountId: this.currentAccountId(),
                      contextId: handle.contextId,
                      pageId: handle.pageId,
                      docGen: handle.docGen,
                      topOrigin: pageInfo.origin,
                      recipientFrameOrigin: recipient.recipientFrameOrigin,
                      ...(liveFrame !== null ? { frameId: liveFrame.frameId } : {}),
                      frameDocGen: recipient.frameDocGen,
                    },
                  });
                  if (!consumed.ok) {
                    receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                    receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                    throw new BrokerRefusal(consumed.reason, consumed.message);
                  }
                  receiptDispatchCount = consumed.record.dispatchCount;
                  this.recordedApprovalIds.delete(parsed.approvalId);
                  this.inFlightApprovals.set(parsed.approvalId, "vault.login");
                }
                await this.driver.click({ ...pinnedSubmit, method: "click" }, handle);
                submitted = true;
                if (parsed.approvalId !== undefined && this.journal !== undefined) {
                  this.inFlightApprovals.delete(parsed.approvalId);
                  if (this.disconnectedApprovals.has(parsed.approvalId) || callSignal.aborted) {
                    this.journal.markWorkerDisconnected(parsed.approvalId);
                    receiptReconciliationRequired = true;
                    throw new BrokerRefusal(
                      "outcome_unknown",
                      `Worker disconnected after login submit for ${parsed.approvalId}`,
                    );
                  }
                  this.journal.markSettled(parsed.approvalId, "succeeded", {
                    fieldsFilled,
                    submitted: true,
                  });
                }
              }

              return {
                authenticated: true,
                recipientOrigin: recipient.recipientFrameOrigin,
                fieldsFilled,
                submitted,
              };
            },
            );
          } finally {
            unpinLoginCeremony();
          }
          break;
        }

        case "vault.verifyEmail": {
          const parsed = verifyEmailSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const gmail = await this.readSignupGmail(
            "link",
            handle,
            parsed.topOrigin,
            parsed.gmail ?? {},
            callSignal,
          );
          this.assertNotFenced(callSignal);
          if (gmail.status !== "available") {
            result =
              gmail.status === "disabled"
                ? {
                    opened: false,
                    status: "disabled" as const,
                    reason:
                      "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
                  }
                : { opened: false, status: gmail.status };
            break;
          }
          const link = new URL(gmail.value);
          if (
            verificationSite(link.href) !== verificationSite(parsed.topOrigin) ||
            link.username ||
            link.password
          ) {
            throw new BrokerRefusal("binding_mismatch", "Verification link does not belong to the signup site");
          }
          const unpin = this.pinAll("ceremony", handle.contextId, `verify-email:${callId}`);
          try {
            result = await this.authority.runExclusiveCeremony(
              {
                principal: this.principal,
                sessionId: this.sessionId,
                contextId: handle.contextId,
                pageId: handle.pageId,
                docGen: handle.docGen,
                kind: "otp",
              },
              async () => {
                this.assertVaultFillAllowedDuringShare("vault.verifyEmail");
                await this.stopActiveShareForCeremony();
                await this.revalidateLiveDelivery(handle, parsed.topOrigin, {
                  allowActiveCeremony: true,
                });
                this.assertNotFenced(callSignal);
                const gate = this.authority.ceremonyGate;
                gate.registerSecretMarker(link.href);
                for (const value of link.searchParams.values()) {
                  gate.registerSecretMarker(value);
                }
                if (link.hash.length > 1) gate.registerSecretMarker(link.hash.slice(1));
                // URL observations can strip the query before scrubbing. Keep
                // opaque path segments sealed without masking ordinary routes.
                for (const segment of link.pathname.split("/")) {
                  if (/^[\w%.-]{20,}$/.test(segment) && /\d/.test(segment)) {
                    gate.registerSecretMarker(segment);
                  }
                }
                try {
                  await withOperatorRequestContext(callSignal, () =>
                    this.driver.navigate(link.href, handle),
                  );
                } catch {
                  throw new BrokerRefusal(
                    "outcome_unknown",
                    "Email verification navigation did not settle",
                    { dispatched: true },
                  );
                }
                return { opened: true, status: "opened" as const };
              },
            );
          } finally {
            unpin();
          }
          break;
        }

        case "vault.otp": {
          this.assertVaultFillAllowedDuringShare("vault.otp");
          const parsed = vaultOtpSchema.parse(rawParams);
          if (parsed.provider !== undefined) {
            assertVaultProviderId(parsed.provider);
          }
          const { handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            frameId: parsed.frameId,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });
          const rawTargets = parsed.targets ?? [parsed.target!];
          const validatedTargets: OpaqueDriverTarget[] = [];
          for (let i = 0; i < rawTargets.length; i += 1) {
            validatedTargets.push(
              await validateAndUnwrapTarget(
                this.driver,
                handle,
                rawTargets.length === 1 ? "target" : `targets[${i}]`,
                normalizeTarget(rawTargets[i]!),
                recipient,
              ),
            );
          }
          const submitTarget =
            parsed.submitTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "submitTarget",
                  normalizeTarget(parsed.submitTarget),
                  recipient,
                )
              : undefined;
          this.assertNotFenced(callSignal);

          // Check driver split-box OTP support before starting a ceremony or resolving an OTP secret,
          // so unsupported drivers always return the typed `unavailable` outcome without hitting
          // `otp_length_mismatch` or touching the vault.
          if (validatedTargets.length > 1 && typeof this.driver.fillOtpGroup !== "function") {
            result = {
              __otpUnresolved: true as const,
              injected: false as const,
              status: "unavailable" as const,
              code: "otp_unavailable" as const,
              reason: "Active browser driver does not support split-box OTP fill",
            };
          } else {
            // Automated (zero Vouchflow attestation) inside one exclusive broker ceremony.
            const unpinOtpCeremony = this.pinAll("ceremony", handle.contextId, `otp:${callId}`);
            try {
              let gmailOtp: VaultOtpResolution = null;
              if (parsed.gmail !== undefined) {
                const site = verificationSite(parsed.topOrigin);
                if (site === null || verificationSite(recipient.recipientFrameOrigin) !== site) {
                  throw new BrokerRefusal(
                    "binding_mismatch",
                    "Gmail OTPs can only be filled on the signup site",
                  );
                }
                const gmail = await this.readSignupGmail(
                  "code",
                  handle,
                  parsed.topOrigin,
                  parsed.gmail,
                  callSignal,
                );
                if (gmail.status === "available") {
                  gmailOtp = { code: gmail.value };
                } else if (gmail.status === "ambiguous") {
                  gmailOtp = {
                    status: "ambiguous",
                    reason: "Multiple verification codes matched the Gmail message",
                  };
                } else if (gmail.status === "disabled") {
                  gmailOtp = {
                    status: "unavailable",
                    reason:
                      "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
                  };
                } else {
                  gmailOtp = {
                    status: "unavailable",
                    reason:
                      gmail.status === "signed_out"
                        ? "Sign in to Gmail in the broker profile and retry"
                        : "No recent Gmail verification code found for the signup site",
                  };
                }
              }
              result = await this.authority.runExclusiveCeremony(
                {
                  principal: this.principal,
                  sessionId: this.sessionId,
                  contextId: handle.contextId,
                  pageId: handle.pageId,
                  docGen: handle.docGen,
                  kind: "otp",
                },
                async () => {
                  this.assertNotFenced(callSignal);
                  await this.stopActiveShareForCeremony();
                  this.assertNotFenced(callSignal);
                  const otpRaw =
                    parsed.gmail !== undefined
                      ? gmailOtp
                      : await this.vault.resolveOtpSecret(parsed.sourceId, parsed.topOrigin, {
                          ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
                          ...(parsed.account !== undefined ? { account: parsed.account } : {}),
                          ...(parsed.approvalId !== undefined
                            ? { approvalId: parsed.approvalId }
                            : {}),
                          ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
                          signal: callSignal,
                        });
                  this.assertNotFenced(callSignal);

                  if (otpRaw === null) {
                    return {
                      __otpUnresolved: true as const,
                      injected: false as const,
                      status: "unavailable" as const,
                      code: "otp_unavailable" as const,
                      reason: "No OTP code available for origin",
                    };
                  }
                  if ("status" in otpRaw && otpRaw.status !== "available") {
                    return {
                      __otpUnresolved: true as const,
                      injected: false as const,
                      status: otpRaw.status,
                      code: `otp_${otpRaw.status}` as const,
                      reason: otpRaw.reason ?? `OTP code is ${otpRaw.status}`,
                      ...(otpRaw.status === "ambiguous" && otpRaw.candidateCount !== undefined
                        ? { candidateCount: otpRaw.candidateCount }
                        : {}),
                      ...(otpRaw.status === "approval_pending"
                        ? {
                            approvalId: otpRaw.approvalId,
                            approvalUrl: otpRaw.approvalUrl,
                            ...(otpRaw.expiresAt !== undefined
                              ? { expiresAt: otpRaw.expiresAt }
                              : {}),
                          }
                        : {}),
                    };
                  }

                  const code = otpRaw.code;
                  if (typeof code !== "string" || code.length === 0) {
                    return {
                      __otpUnresolved: true as const,
                      injected: false as const,
                      status: "unavailable" as const,
                      code: "otp_unavailable" as const,
                      reason: "No OTP code available for origin",
                    };
                  }
                  this.authority.ceremonyGate.registerSecretMarker(code);

                  const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                  this.assertNotFenced(callSignal);
                  const values = validatedTargets.length === 1 ? [code] : [...code];
                  if (values.length !== validatedTargets.length) {
                    throw new BrokerRefusal(
                      "otp_length_mismatch",
                      `OTP length (${values.length}) does not match split-box target count (${validatedTargets.length})`,
                    );
                  }
                  const pinnedTargets: OpaqueDriverTarget[] = [];
                  for (let i = 0; i < validatedTargets.length; i += 1) {
                    const target = validatedTargets[i]!;
                    if (
                      target.kind === "ref" &&
                      typeof this.driver.resolveTargetRefInfo === "function"
                    ) {
                      const info = await this.driver.resolveTargetRefInfo(handle, target.ref);
                      if (info === null || info.stale === true) {
                        throw new BrokerRefusal(
                          "target_stale",
                          `OTP target ${validatedTargets.length === 1 ? "target" : `targets[${i}]`} is stale or detached`,
                        );
                      }
                    }
                    pinnedTargets.push(pinTargetToLiveFrame(target, liveFrame, recipient));
                  }
                  if (typeof this.driver.fillOtpGroup === "function") {
                    await this.driver.fillOtpGroup(
                      handle,
                      pinnedTargets,
                      values,
                      recipient.recipientFrameOrigin,
                    );
                  } else if (pinnedTargets.length === 1) {
                    // Single-field OTP fill for drivers without `fillOtpGroup`.
                    await this.driver.type(pinnedTargets[0]!, code, true, handle);
                    if (typeof this.driver.readInputValue === "function") {
                      const observed = await this.driver.readInputValue(handle, pinnedTargets[0]!);
                      if (observed !== code) {
                        throw new BrokerRefusal(
                          "otp_fill_failed",
                          "OTP input value did not commit after sealed typing",
                        );
                      }
                    }
                  } else {
                    return {
                      __otpUnresolved: true as const,
                      injected: false as const,
                      status: "unavailable" as const,
                      code: "otp_unavailable" as const,
                      reason: "Active browser driver does not support split-box OTP fill",
                    };
                  }

                  let submitted = false;
                  if (submitTarget !== undefined) {
                    const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                      handle,
                      recipient,
                    );
                    this.assertNotFenced(callSignal);
                    const pinnedSubmit = pinTargetToLiveFrame(submitTarget, submitFrame, recipient);
                    await this.driver.click({ ...pinnedSubmit, method: "click" }, handle);
                    submitted = true;
                  }
                  return {
                    injected: true,
                    length: code.length,
                    submitted,
                    ...(parsed.targets !== undefined
                      ? { status: "injected" as const, targetsFilled: validatedTargets.length }
                      : {}),
                  };
                },
              );
            } finally {
              unpinOtpCeremony();
            }
          }
          if (
            result !== null &&
            typeof result === "object" &&
            (result as { __otpUnresolved?: boolean }).__otpUnresolved === true
          ) {
            const unresolved = result as {
              injected: false;
              status: "unavailable" | "expired" | "denied" | "ambiguous" | "approval_pending";
              code: string;
              reason: string;
              candidateCount?: number;
              approvalId?: string;
              approvalUrl?: string;
              expiresAt?: string;
            };
            const receipt = recordReceipt("ok", {
              code: unresolved.code,
              reason: unresolved.reason,
              message: unresolved.reason,
            });
            const payload = this.authority.ceremonyGate.scrubValue({
              injected: false as const,
              status: unresolved.status,
              code: unresolved.code,
              reason: unresolved.reason,
              ...(unresolved.candidateCount !== undefined
                ? { candidateCount: unresolved.candidateCount }
                : {}),
              ...(unresolved.approvalId !== undefined
                ? { approvalId: unresolved.approvalId }
                : {}),
              ...(unresolved.approvalUrl !== undefined
                ? { approvalUrl: unresolved.approvalUrl }
                : {}),
              ...(unresolved.expiresAt !== undefined
                ? { expiresAt: unresolved.expiresAt }
                : {}),
              receiptId: receipt.callId,
            });
            return { ok: true, result: payload, receipt };
          }
          break;
        }

        case "vault.pay": {
          this.assertVaultFillAllowedDuringShare("vault.pay");
          if (containsForbiddenCardToken(rawParams)) {
            throw new BrokerRefusal(
              "forbidden_card_token",
              "Per-digit and raw card tokens ({{pan:N}}, {{cvv:N}}) are disallowed in vault.pay",
            );
          }
          const parsed = vaultPaySchema.parse(rawParams);
          receiptApprovalId = parsed.approvalId;
          receiptSubmitIntentId = parsed.submitIntentId;

          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.pay",
            );
          }

          const currentAccountId = this.currentAccountId();
          const existingByIntent = this.journal.getBySubmitIntent(parsed.submitIntentId);
          const existingByApproval = this.journal.getApproval(parsed.approvalId);

          // Scope duplicate-submit protection strictly to the same payment submit
          // (same submitIntentId or same approvalId) so unrelated orders on the
          // same site are never blocked.
          const blockingRecord =
            (existingByIntent !== null && existingByIntent.status !== "pending"
              ? existingByIntent
              : null) ??
            (existingByApproval !== null && existingByApproval.status !== "pending"
              ? existingByApproval
              : null);

          if (blockingRecord !== null) {
            const sameAccount =
              blockingRecord.accountId === null || blockingRecord.accountId === currentAccountId;
            if (!sameAccount) {
              throw new BrokerRefusal(
                "duplicate_submit_blocked",
                "Payment approval or submit intent is not available for this account",
              );
            }
            const isUnknown =
              blockingRecord.status === "outcome_unknown" ||
              blockingRecord.status === "consumed" ||
              blockingRecord.status === "dispatched";
            receiptApprovalId = blockingRecord.approvalId;
            if (blockingRecord.submitIntentId !== null) {
              receiptSubmitIntentId = blockingRecord.submitIntentId;
            }
            receiptDispatchCount = blockingRecord.dispatchCount;
            receiptReconciliationRequired = isUnknown;
            const status = isUnknown ? "outcome_unknown" : "refused";
            const code = isUnknown ? "outcome_unknown" : "duplicate_submit_blocked";
            const message = isUnknown
              ? `Payment ${blockingRecord.approvalId} has outcome_unknown (dispatchCount=${blockingRecord.dispatchCount}); reconcile before retrying`
              : `Payment ${blockingRecord.approvalId} already finalized/dispatched (${blockingRecord.status}, dispatchCount=${blockingRecord.dispatchCount})`;
            const receipt = recordReceipt(status, { code, message });
            return {
              ok: false,
              error: { code, message },
              receipt,
            };
          }

          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

          const pinnedFramesByPath = new Map<string, PinnedRecipientSpec>();
          const getOrRegisterPaymentFrame = (specInput: {
            framePath: string;
            frameOrigin: string;
            frameDocGen: DocumentGeneration;
            isMainFrame: boolean;
            frameId?: string;
          }): PinnedRecipientSpec => {
            const existing = pinnedFramesByPath.get(specInput.framePath);
            if (existing !== undefined) {
              if (
                existing.recipientFrameOrigin !== specInput.frameOrigin ||
                existing.frameDocGen !== specInput.frameDocGen ||
                existing.isMainFrame !== specInput.isMainFrame
              ) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Conflicting frame pinning for ${specInput.framePath} (${specInput.frameOrigin}, docGen=${String(specInput.frameDocGen)})`,
                );
              }
              if (
                existing.frameId !== undefined &&
                specInput.frameId !== undefined &&
                existing.frameId !== specInput.frameId
              ) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Conflicting frameId pinning for ${specInput.framePath} (${specInput.frameId} vs ${existing.frameId})`,
                );
              }
              if (existing.frameId === undefined && specInput.frameId !== undefined) {
                existing.frameId = specInput.frameId;
              }
              return existing;
            }
            const created: PinnedRecipientSpec = {
              topOrigin: parsed.topOrigin,
              recipientFrameOrigin: specInput.frameOrigin,
              framePath: specInput.framePath,
              frameDocGen: specInput.frameDocGen,
              isMainFrame: specInput.isMainFrame,
              ...(specInput.frameId !== undefined ? { frameId: specInput.frameId } : {}),
            };
            pinnedFramesByPath.set(specInput.framePath, created);
            return created;
          };

          if (parsed.framePath !== undefined) {
            const topSpec = this.buildRecipientSpec({
              topOrigin: parsed.topOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              frameId: parsed.frameId,
              framePath: parsed.framePath,
              frameDocGen: parsed.frameDocGen,
              pageDocGen: handle.docGen,
            });
            pinnedFramesByPath.set(topSpec.framePath, topSpec);
          }

          const validatePaymentTarget = async (
            label: string,
            rawTarget: VaultPayTargetInput,
            role: "card" | "submit",
          ): Promise<ValidatedPaymentTarget> => {
            const assertMainFrameAllowed = (): PinnedRecipientSpec => {
              if (role === "card") {
                if (
                  parsed.recipientFrameOrigin !== parsed.topOrigin ||
                  (parsed.framePath !== undefined && parsed.framePath !== "main")
                ) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} must target pinned child frame ${parsed.framePath ?? parsed.recipientFrameOrigin} (${parsed.recipientFrameOrigin}), not main document`,
                  );
                }
                if (parsed.frameDocGen !== undefined && parsed.frameDocGen !== handle.docGen) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Main-frame frameDocGen (${parsed.frameDocGen}) does not match live page docGen (${handle.docGen})`,
                  );
                }
              }
              return getOrRegisterPaymentFrame({
                framePath: "main",
                frameOrigin: parsed.topOrigin,
                frameDocGen: handle.docGen,
                isMainFrame: true,
                ...(role === "card" && parsed.frameId !== undefined
                  ? { frameId: parsed.frameId }
                  : {}),
              });
            };

            const assertChildFrameAllowed = (frame: {
              framePath: string;
              frameOrigin: string;
              frameUrl: string;
              frameDocGen?: number | DocumentGeneration | undefined;
              frameId?: string | undefined;
            }): PinnedRecipientSpec => {
              if (role === "card" && parsed.framePath === "main") {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} does not match pinned main-frame recipient (${parsed.recipientFrameOrigin})`,
                );
              }
              if (frame.frameOrigin !== parsed.recipientFrameOrigin) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} frameOrigin (${frame.frameOrigin}) does not match pinned recipient (${parsed.recipientFrameOrigin})`,
                );
              }
              assertFrameUrlMatchesOrigin(label, frame.frameUrl, parsed.recipientFrameOrigin);
              if (frame.frameDocGen === undefined) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} requires an explicit pinned frameDocGen`,
                );
              }
              if (
                parsed.framePath !== undefined &&
                frame.framePath === parsed.framePath &&
                parsed.frameDocGen !== undefined &&
                frame.frameDocGen !== parsed.frameDocGen
              ) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} frameDocGen (${String(frame.frameDocGen)}) must match pinned recipient frameDocGen (${String(parsed.frameDocGen)})`,
                );
              }
              if (
                parsed.framePath === undefined &&
                parsed.frameDocGen !== undefined &&
                frame.frameDocGen !== parsed.frameDocGen
              ) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} frameDocGen (${String(frame.frameDocGen)}) must match pinned recipient frameDocGen (${String(parsed.frameDocGen)})`,
                );
              }
              if (parsed.frameId !== undefined) {
                if (parsed.framePath !== undefined && frame.framePath !== parsed.framePath) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} framePath (${frame.framePath}) does not match explicitly pinned frameId (${parsed.frameId}) on ${parsed.framePath}`,
                  );
                }
                if (frame.frameId !== undefined && frame.frameId !== parsed.frameId) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} frameId (${frame.frameId}) does not match pinned recipient frameId (${parsed.frameId})`,
                  );
                }
              }
              const effectiveFrameId =
                (role === "card" ? parsed.frameId : undefined) ?? frame.frameId;
              return getOrRegisterPaymentFrame({
                framePath: frame.framePath,
                frameOrigin: parsed.recipientFrameOrigin,
                frameDocGen: asDocumentGeneration(frame.frameDocGen),
                isMainFrame: false,
                ...(effectiveFrameId !== undefined ? { frameId: effectiveFrameId } : {}),
              });
            };

            if (rawTarget.kind === "selector") {
              const spec = assertMainFrameAllowed();
              return { target: { kind: "selector", selector: rawTarget.selector }, recipient: spec };
            }

            if (rawTarget.kind === "frame") {
              if (rawTarget.frame.framePath === "main") {
                if (rawTarget.frame.frameOrigin !== parsed.topOrigin) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} frameOrigin (${rawTarget.frame.frameOrigin}) does not match topOrigin (${parsed.topOrigin})`,
                  );
                }
                assertFrameUrlMatchesOrigin(label, rawTarget.frame.frameUrl, parsed.topOrigin);
                if (
                  rawTarget.frame.frameDocGen !== undefined &&
                  rawTarget.frame.frameDocGen !== handle.docGen
                ) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} frameDocGen (${String(rawTarget.frame.frameDocGen)}) does not match live page docGen (${String(handle.docGen)})`,
                  );
                }
                const spec = assertMainFrameAllowed();
                return { target: normalizeTarget(rawTarget), recipient: spec };
              }
              const spec = assertChildFrameAllowed(rawTarget.frame);
              return { target: normalizeTarget(rawTarget), recipient: spec };
            }

            // Opaque ref: validate caller assertions AND the stored frame behind the ref.
            if (this.driver.resolveTargetRefInfo === undefined) {
              throw new BrokerRefusal(
                "target_binding_mismatch",
                `Driver does not support verifying opaque ref target ${label} for secret writes`,
              );
            }
            if (rawTarget.frame !== undefined) {
              if (
                rawTarget.framePath !== undefined &&
                rawTarget.frame.framePath !== rawTarget.framePath
              ) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} has conflicting framePath (${rawTarget.framePath}) and frame.framePath (${rawTarget.frame.framePath})`,
                );
              }
              if (
                rawTarget.frameDocGen !== undefined &&
                rawTarget.frame.frameDocGen !== undefined &&
                rawTarget.frame.frameDocGen !== rawTarget.frameDocGen
              ) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} has conflicting frameDocGen (${rawTarget.frameDocGen}) and frame.frameDocGen (${rawTarget.frame.frameDocGen})`,
                );
              }
            }
            const callerFramePath = rawTarget.frame?.framePath ?? rawTarget.framePath;
            const callerFrameDocGen = rawTarget.frame?.frameDocGen ?? rawTarget.frameDocGen;
            const callerFrameOrigin = rawTarget.frame?.frameOrigin;
            const callerFrameUrl = rawTarget.frame?.frameUrl;
            const callerFrameId = rawTarget.frame?.frameId;

            const ref = asOpaqueTargetRef(rawTarget.ref);
            const stored = await this.driver.resolveTargetRefInfo(handle, ref);
            if (stored === null) {
              throw new BrokerRefusal(
                "target_stale",
                `Opaque ref target ${label} is unknown or stale`,
              );
            }
            if (stored.stale === true) {
              throw new BrokerRefusal(
                "target_stale",
                `Opaque ref target ${label} is stale: DOM node was replaced or detached`,
              );
            }

            const storedFrame = stored.frame;
            if (storedFrame === undefined || storedFrame.framePath === "main") {
              if (callerFramePath !== undefined && callerFramePath !== "main") {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} framePath (${callerFramePath}) does not match observed main-frame ref`,
                );
              }
              if (callerFrameOrigin !== undefined && callerFrameOrigin !== parsed.topOrigin) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} frameOrigin (${callerFrameOrigin}) does not match topOrigin (${parsed.topOrigin})`,
                );
              }
              if (callerFrameUrl !== undefined) {
                assertFrameUrlMatchesOrigin(label, callerFrameUrl, parsed.topOrigin);
              }
              if (callerFrameDocGen !== undefined && callerFrameDocGen !== handle.docGen) {
                throw new BrokerRefusal(
                  "target_binding_mismatch",
                  `Field target ${label} frameDocGen (${callerFrameDocGen}) does not match live page docGen (${handle.docGen})`,
                );
              }
              if (storedFrame !== undefined) {
                if (storedFrame.frameOrigin !== parsed.topOrigin) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} frameOrigin (${storedFrame.frameOrigin}) does not match topOrigin (${parsed.topOrigin})`,
                  );
                }
                assertFrameUrlMatchesOrigin(label, storedFrame.frameUrl, parsed.topOrigin);
                if (
                  storedFrame.frameDocGen !== undefined &&
                  storedFrame.frameDocGen !== handle.docGen
                ) {
                  throw new BrokerRefusal(
                    "target_binding_mismatch",
                    `Field target ${label} frameDocGen (${String(storedFrame.frameDocGen)}) does not match live page docGen (${String(handle.docGen)})`,
                  );
                }
              }
              const spec = assertMainFrameAllowed();
              const unwrapped: OpaqueDriverTarget =
                stored.preserveRef === true
                  ? { kind: "ref", ref }
                  : { kind: "selector", selector: stored.selector };
              return { target: unwrapped, recipient: spec };
            }

            if (callerFramePath !== undefined && callerFramePath !== storedFrame.framePath) {
              throw new BrokerRefusal(
                "target_binding_mismatch",
                `Field target ${label} framePath (${callerFramePath}) does not match observed ref framePath (${storedFrame.framePath})`,
              );
            }
            if (callerFrameOrigin !== undefined && callerFrameOrigin !== storedFrame.frameOrigin) {
              throw new BrokerRefusal(
                "target_binding_mismatch",
                `Field target ${label} frameOrigin (${callerFrameOrigin}) does not match observed ref frameOrigin (${storedFrame.frameOrigin})`,
              );
            }
            if (callerFrameUrl !== undefined) {
              assertFrameUrlMatchesOrigin(label, callerFrameUrl, parsed.recipientFrameOrigin);
            }
            if (
              callerFrameId !== undefined &&
              storedFrame.frameId !== undefined &&
              callerFrameId !== storedFrame.frameId
            ) {
              throw new BrokerRefusal(
                "target_binding_mismatch",
                `Field target ${label} frameId (${callerFrameId}) does not match observed ref frameId (${storedFrame.frameId})`,
              );
            }
            if (
              storedFrame.frameDocGen !== undefined &&
              callerFrameDocGen !== undefined &&
              storedFrame.frameDocGen !== callerFrameDocGen
            ) {
              throw new BrokerRefusal(
                "target_binding_mismatch",
                `Field target ${label} frameDocGen (${callerFrameDocGen}) does not match observed ref frameDocGen (${String(storedFrame.frameDocGen)})`,
              );
            }
            const resolvedDocGen =
              storedFrame.frameDocGen ??
              callerFrameDocGen ??
              (parsed.framePath !== undefined && storedFrame.framePath === parsed.framePath
                ? parsed.frameDocGen
                : undefined);
            const spec = assertChildFrameAllowed({
              framePath: storedFrame.framePath,
              frameOrigin: storedFrame.frameOrigin,
              frameUrl: storedFrame.frameUrl,
              frameDocGen: resolvedDocGen,
              frameId: storedFrame.frameId ?? callerFrameId,
            });
            const unwrapped: OpaqueDriverTarget =
              stored.preserveRef === true
                ? { kind: "ref", ref, frame: storedFrame }
                : { kind: "frame", frame: storedFrame, selector: stored.selector };
            return { target: unwrapped, recipient: spec };
          };

          // Validate EVERY field and submit target (including opaque refs across sibling PCI iframes).
          const panTarget = await validatePaymentTarget("panTarget", parsed.fields.panTarget, "card");
          const cvvTarget = await validatePaymentTarget("cvvTarget", parsed.fields.cvvTarget, "card");
          const expiryTarget =
            parsed.fields.expiryTarget !== undefined
              ? await validatePaymentTarget("expiryTarget", parsed.fields.expiryTarget, "card")
              : undefined;
          const expMonthTarget =
            parsed.fields.expMonthTarget !== undefined
              ? await validatePaymentTarget("expMonthTarget", parsed.fields.expMonthTarget, "card")
              : undefined;
          const expYearTarget =
            parsed.fields.expYearTarget !== undefined
              ? await validatePaymentTarget("expYearTarget", parsed.fields.expYearTarget, "card")
              : undefined;
          const holderTarget =
            parsed.fields.holderTarget !== undefined
              ? await validatePaymentTarget("holderTarget", parsed.fields.holderTarget, "card")
              : undefined;
          const submitTarget = await validatePaymentTarget(
            "submitTarget",
            parsed.fields.submitTarget,
            "submit",
          );
          this.assertNotFenced(callSignal);

          const revalidateAllPinnedFrames = async (): Promise<void> => {
            for (const frameSpec of pinnedFramesByPath.values()) {
              await this.resolveLiveRecipientFrame(handle, frameSpec);
              this.assertNotFenced(callSignal);
            }
          };

          // Pin and verify every involved live frame (all sibling PCI iframes + submit frame)
          // BEFORE checking approval & filling any field!
          await revalidateAllPinnedFrames();

          // Bind all card-secret targets AND any child-frame submitTarget to the approved
          // recipient frame; main-frame submitTarget remains bound to topOrigin + docGen.
          const recipientBoundTargets: ValidatedPaymentTarget[] = [
            panTarget,
            cvvTarget,
            ...(expiryTarget !== undefined ? [expiryTarget] : []),
            ...(expMonthTarget !== undefined ? [expMonthTarget] : []),
            ...(expYearTarget !== undefined ? [expYearTarget] : []),
            ...(holderTarget !== undefined ? [holderTarget] : []),
            ...(!submitTarget.recipient.isMainFrame ? [submitTarget] : []),
          ];
          const recipientFramePaths = new Set<string>();
          const recipientFrameIds = new Set<string>();
          const recipientFrameDocGens = new Set<DocumentGeneration>();
          let anyMainRecipientTarget = false;
          for (const target of recipientBoundTargets) {
            recipientFramePaths.add(target.recipient.framePath);
            recipientFrameDocGens.add(target.recipient.frameDocGen);
            if (target.recipient.isMainFrame) {
              anyMainRecipientTarget = true;
            } else if (target.recipient.frameId !== undefined) {
              recipientFrameIds.add(target.recipient.frameId);
            }
          }
          // When a stored approval pins either frameId or frameDocGen, every card
          // target and any child-frame submitTarget must share ONE recipient frame.
          const singleRecipientFrame =
            recipientFramePaths.size === 1 &&
            (anyMainRecipientTarget || recipientFrameIds.size <= 1);
          const singleRecipientFrameId =
            singleRecipientFrame && !anyMainRecipientTarget && recipientFrameIds.size === 1
              ? [...recipientFrameIds][0]
              : undefined;
          const singleRecipientFrameDocGen =
            singleRecipientFrame && recipientFrameDocGens.size === 1
              ? [...recipientFrameDocGens][0]
              : undefined;

          const approvalBinding = {
            principal: this.principal,
            accountId: currentAccountId,
            contextId: handle.contextId,
            pageId: handle.pageId,
            docGen: handle.docGen,
            topOrigin: pageInfo.origin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            ...(singleRecipientFrameId !== undefined ? { frameId: singleRecipientFrameId } : {}),
            ...(singleRecipientFrameDocGen !== undefined
              ? { frameDocGen: singleRecipientFrameDocGen }
              : {}),
          };

          const preCheck = this.journal.verifyPendingApproval({
            approvalId: parsed.approvalId,
            kind: "payment",
            submitIntentId: parsed.submitIntentId,
            binding: approvalBinding,
          });
          if (!preCheck.ok) {
            receiptDispatchCount = preCheck.record?.dispatchCount ?? 0;
            receiptReconciliationRequired = preCheck.reason === "outcome_unknown";
            throw new BrokerRefusal(preCheck.reason, preCheck.message);
          }

          const unpinPayCeremony = this.pinAll("ceremony", handle.contextId, `pay:${callId}`);
          try {
            result = await this.authority.runExclusiveCeremony(
              {
                principal: this.principal,
                sessionId: this.sessionId,
                contextId: handle.contextId,
                pageId: handle.pageId,
                docGen: handle.docGen,
                kind: "payment",
                approvalId: parsed.approvalId,
              },
              async () => {
              this.assertNotFenced(callSignal);
              await this.stopActiveShareForCeremony();
              this.assertNotFenced(callSignal);
              // Re-verify the exact approval/submit intent inside the exclusive ceremony
              // before resolving card secrets so concurrent retries of the same submit fail closed.
              const inCeremonyCheck = this.journal!.verifyPendingApproval({
                approvalId: parsed.approvalId,
                kind: "payment",
                submitIntentId: parsed.submitIntentId,
                binding: approvalBinding,
              });
              if (!inCeremonyCheck.ok) {
                receiptDispatchCount = inCeremonyCheck.record?.dispatchCount ?? 0;
                receiptReconciliationRequired = inCeremonyCheck.reason === "outcome_unknown";
                throw new BrokerRefusal(inCeremonyCheck.reason, inCeremonyCheck.message);
              }
              await revalidateAllPinnedFrames();
              const card = await this.vault.resolveCardSecret(parsed.cardId, parsed.approvalId);
              this.assertNotFenced(callSignal);
              if (card === null) {
                throw new BrokerRefusal(
                  "card_not_available",
                  `Card ${parsed.cardId} is not authorized for approval ${parsed.approvalId}`,
                );
              }
              this.authority.ceremonyGate.registerCardMask({ pan: card.pan, cvv: card.cvv });
              // Revalidate EVERY pinned sibling/submit frame after card release and before the first write.
              await revalidateAllPinnedFrames();

              const fillPinned = async (
                validated: ValidatedPaymentTarget,
                value: string,
                sealed: boolean,
              ): Promise<void> => {
                const { liveFrame } = await this.resolveLiveRecipientFrame(
                  handle,
                  validated.recipient,
                );
                this.assertNotFenced(callSignal);
                const pinned = pinTargetToLiveFrame(
                  validated.target,
                  liveFrame,
                  validated.recipient,
                );
                await this.driver.type(pinned, value, sealed, handle);
              };

              await fillPinned(panTarget, card.pan, true);
              await fillPinned(cvvTarget, card.cvv, true);
              if (expiryTarget !== undefined) {
                if (
                  card.expMonth === undefined ||
                  card.expMonth.trim().length === 0 ||
                  card.expYear === undefined ||
                  card.expYear.trim().length === 0
                ) {
                  throw new BrokerRefusal(
                    "card_not_available",
                    `Card ${parsed.cardId} is missing expiry month/year required for expiryTarget`,
                  );
                }
                await fillPinned(
                  expiryTarget,
                  formatCombinedExpiry(card.expMonth, card.expYear),
                  false,
                );
              } else {
                if (expMonthTarget !== undefined && card.expMonth !== undefined) {
                  await fillPinned(expMonthTarget, card.expMonth, false);
                }
                if (expYearTarget !== undefined && card.expYear !== undefined) {
                  await fillPinned(expYearTarget, card.expYear, false);
                }
              }
              if (holderTarget !== undefined && card.holder !== undefined) {
                await fillPinned(holderTarget, card.holder, false);
              }

              // Revalidate EVERY pinned sibling/submit frame before committing WAL submit intent.
              await revalidateAllPinnedFrames();
              const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                handle,
                submitTarget.recipient,
              );
              this.assertNotFenced(callSignal);
              const pinnedSubmit = pinTargetToLiveFrame(
                submitTarget.target,
                submitFrame,
                submitTarget.recipient,
              );

              const consumed = this.journal!.consumeApprovalAndRecordIntent({
                approvalId: parsed.approvalId,
                kind: "payment",
                submitIntentId: parsed.submitIntentId,
                binding: approvalBinding,
                detail: {
                  cardId: parsed.cardId,
                  ...(parsed.amountCents !== undefined ? { amountCents: parsed.amountCents } : {}),
                  ...(parsed.currency !== undefined ? { currency: parsed.currency } : {}),
                },
              });
              if (!consumed.ok) {
                if (consumed.record !== null) {
                  receiptApprovalId = consumed.record.approvalId;
                  if (consumed.record.submitIntentId !== null) {
                    receiptSubmitIntentId = consumed.record.submitIntentId;
                  }
                }
                receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                throw new BrokerRefusal(consumed.reason, consumed.message);
              }
              receiptDispatchCount = consumed.record.dispatchCount;
              this.recordedApprovalIds.delete(parsed.approvalId);
              this.inFlightApprovals.set(parsed.approvalId, "vault.pay");

              let onSubmitAbort: (() => void) | undefined;
              const abortWhileSubmitting = new Promise<never>((_resolve, reject) => {
                onSubmitAbort = () => {
                  this.disconnectedApprovals.add(parsed.approvalId);
                  this.journal!.markWorkerDisconnected(
                    parsed.approvalId,
                    "worker_disconnected_post_submit",
                  );
                  reject(
                    new BrokerRefusal(
                      "outcome_unknown",
                      `Worker disconnected after submit dispatch for ${parsed.approvalId}`,
                    ),
                  );
                };
                if (callSignal.aborted) {
                  onSubmitAbort();
                  return;
                }
                callSignal.addEventListener("abort", onSubmitAbort, { once: true });
              });

              let submitSettled = false;
              const submitPromise = (
                this.driver.submitPayment !== undefined
                  ? this.driver.submitPayment(handle, pinnedSubmit, {
                      approvalId: parsed.approvalId,
                      submitIntentId: parsed.submitIntentId,
                    })
                  : this.driver.click({ ...pinnedSubmit, method: "click" }, handle)
              )
                .then(
                  () => undefined,
                  (err: unknown) => {
                    if (callSignal.aborted || this.disconnectedApprovals.has(parsed.approvalId)) {
                      return undefined;
                    }
                    throw err;
                  },
                )
                .finally(() => {
                  submitSettled = true;
                });
              // Prevent unhandled rejection if abort wins the race and submit fails later.
              void submitPromise.catch(() => undefined);

              try {
                await Promise.race([submitPromise, abortWhileSubmitting]);
              } catch (submitError) {
                this.inFlightApprovals.delete(parsed.approvalId);
                if (!submitSettled) {
                  // Keep the underlying browser submit fenced as an active mutation until it
                  // settles so no second ceremony can start secret work while it is still running.
                  this.authority.trackDetachedMutation(
                    this.principal,
                    this.sessionId,
                    submitPromise,
                  );
                }
                this.journal!.markWorkerDisconnected(
                  parsed.approvalId,
                  submitError instanceof Error ? submitError.message : "submit_interrupted",
                );
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Payment submit interrupted after WAL commit for ${parsed.approvalId}`,
                );
              } finally {
                if (onSubmitAbort !== undefined) {
                  callSignal.removeEventListener("abort", onSubmitAbort);
                }
              }

              this.inFlightApprovals.delete(parsed.approvalId);
              if (this.disconnectedApprovals.has(parsed.approvalId) || callSignal.aborted) {
                this.journal!.markWorkerDisconnected(
                  parsed.approvalId,
                  "worker_disconnected_post_submit",
                );
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Worker disconnected after submit dispatch for ${parsed.approvalId}`,
                );
              }

              const settled = this.journal!.markSettled(parsed.approvalId, "succeeded", {
                submitIntentId: parsed.submitIntentId,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
              });
              if (settled?.status === "outcome_unknown") {
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Payment ${parsed.approvalId} transitioned to outcome_unknown before settlement`,
                );
              }

              return {
                submitted: true,
                approvalId: parsed.approvalId,
                submitIntentId: parsed.submitIntentId,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
                dispatchCount: receiptDispatchCount ?? 1,
              };
            },
            );
          } finally {
            unpinPayCeremony();
            this.releasePendingApprovalPin(parsed.approvalId);
          }
          break;
        }

        case "vault.enrollTotp": {
          // Register the supplied TOTP secret BEFORE validation or API calls so
          // the ceremony gate scrubs it from any error, receipt, or output.
          if (typeof rawParams.secret === "string") {
            const rawSecret = rawParams.secret;
            const trimmedSecret = rawSecret.trim();
            if (trimmedSecret.length > 0) {
              this.authority.ceremonyGate.registerSecretMarker(rawSecret);
              if (trimmedSecret !== rawSecret) {
                this.authority.ceremonyGate.registerSecretMarker(trimmedSecret);
              }
              if (trimmedSecret.toLowerCase().startsWith("otpauth://")) {
                try {
                  const parsedUri = new URL(trimmedSecret);
                  const seedParam = parsedUri.searchParams.get("secret")?.trim();
                  if (seedParam && seedParam.length > 0) {
                    this.authority.ceremonyGate.registerSecretMarker(seedParam);
                  }
                } catch {
                  // Malformed URI; raw secret is already registered for redaction.
                }
              }
            }
          }
          const parsed = vaultEnrollTotpSchema.parse(rawParams);
          if (parsed.provider !== undefined) {
            const provider = assertVaultProviderId(parsed.provider);
            this.vault.assertProviderAvailable?.(provider);
          }
          if (this.vault.enrollTotp === undefined) {
            throw new BrokerRefusal(
              "vault_enroll_totp_not_supported",
              "Configured vault provider does not support vault.enrollTotp",
            );
          }
          const enrolled = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              return await this.vault.enrollTotp!({
                ...(parsed.sourceId !== undefined ? { sourceId: parsed.sourceId } : {}),
                ...(parsed.service !== undefined ? { service: parsed.service } : {}),
                ...(parsed.reference !== undefined ? { reference: parsed.reference } : {}),
                ...(parsed.name !== undefined ? { name: parsed.name } : {}),
                secret: parsed.secret,
                ...(parsed.origin !== undefined ? { origin: parsed.origin } : {}),
                ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
                ...(parsed.account !== undefined ? { account: parsed.account } : {}),
                signal,
              });
            },
            { signal: callSignal },
          );
          result = {
            enrolled: true as const,
            reference: enrolled.reference,
            hasTotp: true as const,
            ...(enrolled.provider !== undefined ? { provider: enrolled.provider } : {}),
          };
          break;
        }

        case "vault.capture": {
          assertNoCaptureDestinationOverride(rawParams, false);
          const parsed = vaultCaptureSchema.parse(rawParams);
          const hints = captureHostHints(parsed.origin, parsed.kind, parsed.apiHosts);
          if (parsed.provider !== undefined) {
            const provider = assertVaultProviderId(parsed.provider);
            this.vault.assertProviderAvailable?.(provider);
          }
          if (this.captureDestinationExplicit) {
            if (this.captureDestination.kind === "caller_sink") {
              if (parsed.provider !== undefined || parsed.account !== undefined) {
                throw new BrokerRefusal(
                  "destination_override_rejected",
                  "Session capture destination is bound to caller_sink and cannot be redirected to a vault provider",
                );
              }
              if (this.callerCaptureSink === undefined) {
                throw new BrokerRefusal(
                  "destination_override_rejected",
                  "Session capture destination is bound to caller_sink; use vault.captureFromPage instead of writing to a vault",
                );
              }
              if (parsed.fields === undefined || Object.keys(parsed.fields).length === 0) {
                throw new BrokerRefusal(
                  "invalid_arguments",
                  "vault.capture requires non-empty fields to persist in caller_sink",
                );
              }
              const stored = await this.callerCaptureSink.store({
                operationId: callId,
                name: parsed.name,
                origin: parsed.origin,
                kind: parsed.kind,
                ...hints,
                fields: parsed.fields,
                ...(parsed.label !== undefined ? { label: parsed.label } : {}),
                ...(parsed.authShape !== undefined ? { authShape: parsed.authShape } : {}),
                createOnly: true,
              });
              result = {
                entryId: stored.entryId,
                stored: true,
                destination: "caller_sink",
                ...(parsed.label !== undefined ? { label: parsed.label } : {}),
              };
              break;
            }
            if (
              (parsed.provider !== undefined &&
                parsed.provider !== this.captureDestination.provider) ||
              (parsed.account !== undefined &&
                parsed.account !== this.captureDestination.account)
            ) {
              throw new BrokerRefusal(
                "destination_override_rejected",
                "Session capture destination is immutably bound at session open and cannot be overridden",
              );
            }
          }
          if (this.vault.capture === undefined) {
            throw new BrokerRefusal(
              "vault_capture_not_configured",
              "Vault capture is not configured on this broker",
            );
          }
          const effectiveProvider =
            this.captureDestinationExplicit && this.captureDestination.kind === "vault"
              ? this.captureDestination.provider
              : parsed.provider;
          const effectiveAccount =
            this.captureDestinationExplicit && this.captureDestination.kind === "vault"
              ? this.captureDestination.account
              : parsed.account;
          result = await this.vault.capture({
            name: parsed.name,
            origin: parsed.origin,
            kind: parsed.kind,
            ...hints,
            ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
            ...(effectiveProvider !== undefined ? { provider: effectiveProvider } : {}),
            ...(effectiveAccount !== undefined ? { account: effectiveAccount } : {}),
            ...(parsed.label !== undefined ? { label: parsed.label } : {}),
            ...(parsed.authShape !== undefined ? { authShape: parsed.authShape } : {}),
            signal: callSignal,
          });
          break;
        }

        case "vault.captureFromPage": {
          // Trusted wire-mode caller_sink confirmation (authenticated by per-operation
          // confirmToken sent exclusively inside stripped `callerSinkDelivery`).
          if ("confirmOperationId" in rawParams || "confirmToken" in rawParams) {
            const confirm = vaultCaptureConfirmSchema.parse(rawParams);
            const alreadyConfirmed = this.confirmedWireCaptures.get(confirm.confirmOperationId);
            if (
              alreadyConfirmed !== undefined &&
              alreadyConfirmed.confirmToken === confirm.confirmToken
            ) {
              if (
                confirm.paramsFingerprint !== undefined &&
                confirm.paramsFingerprint !== alreadyConfirmed.paramsFingerprint
              ) {
                throw new BrokerRefusal(
                  "operation_parameter_mismatch",
                  `Capture confirmation "${confirm.confirmOperationId}" parameters do not match original intent`,
                );
              }
              // Idempotent retry of a confirmation whose previous reply was dropped on the wire.
              // Only disarm if the fence still belongs to the exact reveal this capture owned.
              if (alreadyConfirmed.stored && alreadyConfirmed.fenceEpoch !== null) {
                this.disarmPreRevealFence(alreadyConfirmed.fenceEpoch);
              }
              result = {
                confirmed: true,
                stored: alreadyConfirmed.stored,
                operationId: confirm.confirmOperationId,
                ...(alreadyConfirmed.entryId !== undefined
                  ? { entryId: alreadyConfirmed.entryId }
                  : {}),
              };
              break;
            }
            const pending = this.pendingWireCaptures.get(confirm.confirmOperationId);
            if (pending === undefined || pending.confirmToken !== confirm.confirmToken) {
              throw new BrokerRefusal(
                "invalid_arguments",
                "Unknown or unauthorized capture confirmation token",
              );
            }
            if (
              confirm.paramsFingerprint !== undefined &&
              confirm.paramsFingerprint !== pending.paramsFingerprint
            ) {
              throw new BrokerRefusal(
                "operation_parameter_mismatch",
                `Capture confirmation "${confirm.confirmOperationId}" parameters do not match original intent`,
              );
            }
            this.pendingWireCaptures.delete(confirm.confirmOperationId);
            if (confirm.stored === true && confirm.entryId !== undefined) {
              this.captureOperations.set(pending.opScopeKey, {
                status: "committed",
                entryId: confirm.entryId,
                destination: pending.destination,
                fieldNames: pending.fieldNames,
                origin: pending.origin,
                paramsFingerprint: pending.paramsFingerprint,
                fenceEpoch: pending.fenceEpoch,
              });
              this.captureCreateOnlyNames.set(pending.nameScopeKey, confirm.confirmOperationId);
              this.journal?.upsertCaptureOperation({
                opScopeKey: pending.opScopeKey,
                operationId: confirm.confirmOperationId,
                nameScopeKey: pending.nameScopeKey,
                status: "committed",
                entryId: confirm.entryId,
                destination: pending.destination,
                fieldNames: [...pending.fieldNames],
                origin: pending.origin,
                paramsFingerprint: pending.paramsFingerprint,
              });
              this.confirmedWireCaptures.set(confirm.confirmOperationId, {
                confirmToken: confirm.confirmToken,
                stored: true,
                entryId: confirm.entryId,
                paramsFingerprint: pending.paramsFingerprint,
                fenceEpoch: pending.fenceEpoch,
              });
              if (pending.fenceEpoch !== null) {
                this.disarmPreRevealFence(pending.fenceEpoch);
              }
              result = {
                confirmed: true,
                stored: true,
                operationId: confirm.confirmOperationId,
                entryId: confirm.entryId,
              };
            } else {
              if (confirm.outcome === "ambiguous") {
                this.captureOperations.set(pending.opScopeKey, {
                  status: "ambiguous",
                  name: pending.name,
                  origin: pending.origin,
                  destination: pending.destination,
                  paramsFingerprint: pending.paramsFingerprint,
                  fenceEpoch: pending.fenceEpoch,
                });
                this.captureCreateOnlyNames.set(pending.nameScopeKey, confirm.confirmOperationId);
                this.journal?.upsertCaptureOperation({
                  opScopeKey: pending.opScopeKey,
                  operationId: confirm.confirmOperationId,
                  nameScopeKey: pending.nameScopeKey,
                  status: "ambiguous",
                  entryId: null,
                  destination: pending.destination,
                  fieldNames: [...pending.fieldNames],
                  origin: pending.origin,
                  paramsFingerprint: pending.paramsFingerprint,
                });
                // Keep confirmToken valid for a later reconciled `stored: true` confirmation!
                this.pendingWireCaptures.set(confirm.confirmOperationId, pending);
              } else {
                this.captureOperations.delete(pending.opScopeKey);
                if (this.captureCreateOnlyNames.get(pending.nameScopeKey) === confirm.confirmOperationId) {
                  this.captureCreateOnlyNames.delete(pending.nameScopeKey);
                }
                this.journal?.deleteCaptureOperation(pending.opScopeKey);
                this.confirmedWireCaptures.set(confirm.confirmOperationId, {
                  confirmToken: confirm.confirmToken,
                  stored: false,
                  paramsFingerprint: pending.paramsFingerprint,
                  fenceEpoch: pending.fenceEpoch,
                });
              }
              // Keep preRevealFence armed on failure while the one-time value may still be on screen.
              result = {
                confirmed: true,
                stored: false,
                operationId: confirm.confirmOperationId,
              };
            }
            break;
          }

          let captureCommittedFenceEpoch: number | null = null;
          try {
            assertNoCaptureDestinationOverride(rawParams, true);
            const parsed = vaultCaptureFromPageSchema.parse(rawParams);
            const hints = captureHostHints(parsed.expectedOrigin, parsed.kind, parsed.apiHosts);
            if (parsed.recipientFrameOrigin && parsed.recipientFrameOrigin !== parsed.expectedOrigin) {
              captureHostHints(parsed.recipientFrameOrigin, parsed.kind, parsed.apiHosts);
            }
            const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
            this.assertNotFenced(callSignal);
            receiptContextId = handle.contextId;
            receiptPageId = handle.pageId;
            receiptDocGen = handle.docGen;

            if (pageInfo.origin !== parsed.expectedOrigin) {
              throw new BrokerRefusal(
                "binding_mismatch",
                `Capture expectedOrigin (${parsed.expectedOrigin}) does not match live page origin (${pageInfo.origin})`,
              );
            }

            const recipient = this.buildRecipientSpec({
              topOrigin: parsed.expectedOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              frameId: parsed.frameId,
              framePath: parsed.framePath,
              frameDocGen: parsed.frameDocGen,
              pageDocGen: handle.docGen,
            });

            const rawTarget: OpaqueDriverTarget =
              parsed.target !== undefined
                ? normalizeTarget(parsed.target)
                : { kind: "ref", ref: asOpaqueTargetRef(parsed.elementRef!) };

            // Require document-bound opaque node refs (never raw CSS/text/role selectors)
            // so a same-document element replacement cannot silently redirect capture.
            if (rawTarget.kind !== "ref") {
              throw new BrokerRefusal(
                "invalid_arguments",
                "vault.captureFromPage requires a document-bound opaque element ref (not a raw selector)",
              );
            }

            // Sample matching fence epoch BEFORE entering the ceremony, authorizing fence
            // release ONLY if an active reveal fence explicitly authorized THIS exact capture
            // (matching `{ pageId, docGen }`, `operationId`, AND the exact authorized target).
            const captureTargetRefInfo =
              typeof this.driver.resolveTargetRefInfo === "function"
                ? await this.driver.resolveTargetRefInfo(handle, rawTarget.ref)
                : null;
            const captureFenceEpoch = this.findMatchingRevealFenceEpoch(
              handle.pageId,
              handle.docGen,
              parsed.operationId,
              String(rawTarget.ref),
              captureTargetRefInfo?.nodeIdentity,
            );

            const validatedTarget = await validateAndUnwrapTarget(
              this.driver,
              handle,
              "captureTarget",
              rawTarget,
              recipient,
            );
            this.assertNotFenced(callSignal);

            const dest = this.captureDestination;
            const destinationLabel =
              dest.kind === "vault" ? `vault:${dest.provider}` : "caller_sink";
            const destinationIdentity = encodeCaptureDestinationIdentity(dest);
            const accountKey = this.currentAccountId() ?? "";
            const opScopeKey = encodeCaptureOpScopeKey({
              agentId: this.principal.agentId,
              accountId: accountKey,
              destinationIdentity,
              operationId: parsed.operationId,
            });
            const nameScopeKey = encodeCaptureNameScopeKey({
              destinationIdentity,
              accountId: accountKey,
              origin: parsed.expectedOrigin,
              kind: parsed.kind,
              name: parsed.name,
              ...(parsed.label !== undefined ? { label: parsed.label } : {}),
            });
            const paramsFingerprint = computeCanonicalCaptureFingerprint(destinationIdentity, {
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              expectedOrigin: parsed.expectedOrigin,
              recipientFrameOrigin:
                parsed.recipientFrameOrigin ??
                rawTarget.frame?.frameOrigin ??
                recipient.recipientFrameOrigin,
              frameId: parsed.frameId ?? recipient.frameId ?? rawTarget.frame?.frameId,
              framePath: parsed.framePath ?? rawTarget.frame?.framePath ?? recipient.framePath,
              frameDocGen:
                parsed.frameDocGen ?? rawTarget.frame?.frameDocGen ?? recipient.frameDocGen,
              elementRef: String(rawTarget.ref),
              strategy: parsed.strategy,
              name: parsed.name,
              kind: parsed.kind,
              ...hints,
              fieldName: parsed.fieldName,
              label: parsed.label,
              authShape: parsed.authShape,
            });
            if (paramsFingerprint === null) {
              throw new BrokerRefusal(
                "invalid_arguments",
                "Unable to compute canonical capture intent fingerprint",
              );
            }
            const captureLabelResult =
              parsed.label !== undefined ? { label: parsed.label } : {};
            const captureMeta = {
              ...captureLabelResult,
              ...(parsed.authShape !== undefined ? { authShape: parsed.authShape } : {}),
            };
            const providerIdempotencyKey = deriveProviderCaptureIdempotencyKey({
              destinationIdentity,
              operationId: parsed.operationId,
              paramsFingerprint,
            });

            const releaseInFlightReservation = (): void => {
              const cur = this.captureOperations.get(opScopeKey);
              if (cur?.status === "in_flight") {
                this.captureOperations.delete(opScopeKey);
                if (this.captureCreateOnlyNames.get(nameScopeKey) === parsed.operationId) {
                  this.captureCreateOnlyNames.delete(nameScopeKey);
                }
              }
              const durableCur = this.journal?.getCaptureOperation(opScopeKey);
              if (durableCur?.status === "in_flight") {
                this.journal?.deleteCaptureOperation(opScopeKey);
              }
            };

            // 1. Atomic reservation of `(opScopeKey, nameScopeKey)` under `(account, destination)`.
            //    Enforces unique create-only name locks across concurrent captures, rejects
            //    replays with mismatched capture parameters, and keeps ambiguous writes locked
            //    until reconciled.
            const cachedOp = this.captureOperations.get(opScopeKey);
            let reservedInMemory = false;
            let reservedAmbiguous = false;
            let wirePendingReconcile = false;
            const existingPendingWire = this.pendingWireCaptures.get(parsed.operationId);

            if (this.journal !== undefined) {
              const reservation = this.journal.reserveCaptureOperation({
                opScopeKey,
                operationId: parsed.operationId,
                nameScopeKey,
                destination: destinationLabel,
                fieldNames: [parsed.fieldName],
                origin: parsed.expectedOrigin,
                paramsFingerprint,
              });
              if (reservation.outcome === "parameter_mismatch") {
                throw new BrokerRefusal(
                  "operation_parameter_mismatch",
                  `Capture operation "${parsed.operationId}" was previously recorded with different parameters`,
                );
              }
              if (reservation.outcome === "name_collision") {
                throw new BrokerRefusal(
                  "credential_already_exists",
                  `Create-only capture refused: credential "${parsed.name}" already exists or is reserved for ${parsed.expectedOrigin}`,
                );
              }
              if (reservation.outcome === "committed" && reservation.record.entryId !== null) {
                const priorEpoch = cachedOp?.fenceEpoch ?? null;
                this.captureOperations.set(opScopeKey, {
                  status: "committed",
                  entryId: reservation.record.entryId,
                  destination: reservation.record.destination,
                  fieldNames: reservation.record.fieldNames,
                  origin: reservation.record.origin,
                  paramsFingerprint,
                  fenceEpoch: priorEpoch,
                });
                this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                captureCommittedFenceEpoch = priorEpoch;
                result = {
                  captured: true,
                  ...captureLabelResult,
                  stored: true,
                  created: false,
                  reconciled: true,
                  operationId: parsed.operationId,
                  entryId: reservation.record.entryId,
                  destination: reservation.record.destination,
                  fieldNames: [...reservation.record.fieldNames],
                  origin: reservation.record.origin,
                };
                break;
              }
              if (reservation.outcome === "in_flight") {
                if (
                  dest.kind === "caller_sink" &&
                  this.callerCaptureSink === undefined &&
                  existingPendingWire !== undefined &&
                  existingPendingWire.opScopeKey === opScopeKey &&
                  existingPendingWire.paramsFingerprint === paramsFingerprint
                ) {
                  wirePendingReconcile = true;
                } else {
                  throw new BrokerRefusal(
                    "capture_in_flight",
                    `Capture operation "${parsed.operationId}" is already in flight; wait or reconcile before retrying`,
                  );
                }
              } else if (reservation.outcome === "ambiguous") {
                reservedAmbiguous = true;
              } else {
                // `reservation.outcome === "reserved"`: mirror in-process reservation atomically.
                this.captureOperations.set(opScopeKey, {
                  status: "in_flight",
                  name: parsed.name,
                  origin: parsed.expectedOrigin,
                  destination: destinationLabel,
                  paramsFingerprint,
                  fenceEpoch: captureFenceEpoch,
                });
                this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                reservedInMemory = true;
              }
            } else {
              // In-process atomic reservation when no SQLite journal is configured.
              if (cachedOp !== undefined) {
                if (cachedOp.paramsFingerprint !== paramsFingerprint) {
                  throw new BrokerRefusal(
                    "operation_parameter_mismatch",
                    `Capture operation "${parsed.operationId}" was previously recorded with different parameters`,
                  );
                }
                if (cachedOp.status === "committed") {
                  captureCommittedFenceEpoch = cachedOp.fenceEpoch;
                  result = {
                    captured: true,
                    ...captureLabelResult,
                    stored: true,
                    created: false,
                    reconciled: true,
                    operationId: parsed.operationId,
                    entryId: cachedOp.entryId,
                    destination: cachedOp.destination,
                    fieldNames: [...cachedOp.fieldNames],
                    origin: cachedOp.origin,
                  };
                  break;
                }
                if (cachedOp.status === "in_flight") {
                  if (
                    dest.kind === "caller_sink" &&
                    this.callerCaptureSink === undefined &&
                    existingPendingWire !== undefined &&
                    existingPendingWire.opScopeKey === opScopeKey &&
                    existingPendingWire.paramsFingerprint === paramsFingerprint
                  ) {
                    wirePendingReconcile = true;
                  } else {
                    throw new BrokerRefusal(
                      "capture_in_flight",
                      `Capture operation "${parsed.operationId}" is already in flight; wait or reconcile before retrying`,
                    );
                  }
                } else {
                  reservedAmbiguous = true;
                }
              } else {
                const existingNameOp = this.captureCreateOnlyNames.get(nameScopeKey);
                if (existingNameOp !== undefined && existingNameOp !== parsed.operationId) {
                  throw new BrokerRefusal(
                    "credential_already_exists",
                    `Create-only capture refused: credential "${parsed.name}" already exists or is reserved for ${parsed.expectedOrigin}`,
                  );
                }
                this.captureOperations.set(opScopeKey, {
                  status: "in_flight",
                  name: parsed.name,
                  origin: parsed.expectedOrigin,
                  destination: destinationLabel,
                  paramsFingerprint,
                  fenceEpoch: captureFenceEpoch,
                });
                this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                reservedInMemory = true;
              }
            }

            // 2. Reconcile against destination provider/sink ONLY when a matching prior
            //    broker reservation (with verified canonical paramsFingerprint) already exists.
            //    Never attach an unrelated old provider receipt to a fresh capture intent.
            try {
              if (
                reservedAmbiguous &&
                dest.kind === "caller_sink" &&
                this.callerCaptureSink?.reconcile !== undefined
              ) {
                const reconciled = await this.callerCaptureSink.reconcile(parsed.operationId);
                if (reconciled !== null) {
                  const priorEpoch = cachedOp?.fenceEpoch ?? null;
                  const fieldNames = [parsed.fieldName];
                  this.captureOperations.set(opScopeKey, {
                    status: "committed",
                    entryId: reconciled.entryId,
                    destination: destinationLabel,
                    fieldNames,
                    origin: parsed.expectedOrigin,
                    paramsFingerprint,
                    fenceEpoch: priorEpoch,
                  });
                  this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                  this.journal?.upsertCaptureOperation({
                    opScopeKey,
                    operationId: parsed.operationId,
                    nameScopeKey,
                    status: "committed",
                    entryId: reconciled.entryId,
                    destination: destinationLabel,
                    fieldNames,
                    origin: parsed.expectedOrigin,
                    paramsFingerprint,
                  });
                  captureCommittedFenceEpoch = priorEpoch;
                  result = {
                    captured: true,
                    ...captureLabelResult,
                    stored: true,
                    created: false,
                    reconciled: true,
                    operationId: parsed.operationId,
                    entryId: reconciled.entryId,
                    destination: destinationLabel,
                    fieldNames,
                    origin: parsed.expectedOrigin,
                  };
                  break;
                }
              } else if (
                reservedAmbiguous &&
                dest.kind === "vault" &&
                this.vault.reconcileCapture !== undefined
              ) {
                let reconciled: { entryId: string; stored: true; provider?: VaultProviderId } | null;
                try {
                  reconciled = await this.vault.reconcileCapture(providerIdempotencyKey, {
                    provider: dest.provider,
                    ...(dest.account !== undefined ? { account: dest.account } : {}),
                    signal: callSignal,
                  });
                } catch (reconcileErr) {
                  if (
                    reconcileErr instanceof BrokerRefusal &&
                    reconcileErr.code === "outcome_unknown"
                  ) {
                    receiptReconciliationRequired = true;
                    throw reconcileErr;
                  }
                  throw reconcileErr;
                }
                if (reconciled !== null) {
                  const priorEpoch = cachedOp?.fenceEpoch ?? null;
                  const fieldNames = [parsed.fieldName];
                  this.captureOperations.set(opScopeKey, {
                    status: "committed",
                    entryId: reconciled.entryId,
                    destination: destinationLabel,
                    fieldNames,
                    origin: parsed.expectedOrigin,
                    paramsFingerprint,
                    fenceEpoch: priorEpoch,
                  });
                  this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                  this.journal?.upsertCaptureOperation({
                    opScopeKey,
                    operationId: parsed.operationId,
                    nameScopeKey,
                    status: "committed",
                    entryId: reconciled.entryId,
                    destination: destinationLabel,
                    fieldNames,
                    origin: parsed.expectedOrigin,
                    paramsFingerprint,
                  });
                  captureCommittedFenceEpoch = priorEpoch;
                  result = {
                    captured: true,
                    ...captureLabelResult,
                    stored: true,
                    created: false,
                    reconciled: true,
                    operationId: parsed.operationId,
                    entryId: reconciled.entryId,
                    destination: destinationLabel,
                    fieldNames,
                    origin: parsed.expectedOrigin,
                  };
                  break;
                }
              }

              // Wire-mode caller_sink recovery: broker has validated live page/frame scope and
              // canonical intent fingerprint; hand a signed reconciliation token back to the
              // trusted SDK so it reconciles against its local sink and confirms back to broker.
              if (
                dest.kind === "caller_sink" &&
                this.callerCaptureSink === undefined &&
                (reservedAmbiguous || wirePendingReconcile)
              ) {
                const priorFenceEpoch =
                  existingPendingWire?.fenceEpoch ?? cachedOp?.fenceEpoch ?? captureFenceEpoch;
                const confirmToken = existingPendingWire?.confirmToken ?? randomUUID();
                const fieldNames = [parsed.fieldName];
                this.pendingWireCaptures.set(parsed.operationId, {
                  confirmToken,
                  opScopeKey,
                  nameScopeKey,
                  destination: destinationLabel,
                  fieldNames,
                  origin: parsed.expectedOrigin,
                  name: parsed.name,
                  paramsFingerprint,
                  fenceEpoch: priorFenceEpoch,
                });
                callerSinkReconcile = {
                  operationId: parsed.operationId,
                  confirmToken,
                  paramsFingerprint,
                  origin: parsed.expectedOrigin,
                  fieldNames,
                  ...(dest.sinkId !== undefined ? { sinkId: dest.sinkId } : {}),
                };
                result = {
                  captured: true,
                  ...captureLabelResult,
                  stored: false,
                  pendingCallerSinkReconcile: true,
                  created: false,
                  reconciled: false,
                  operationId: parsed.operationId,
                  destination: destinationLabel,
                  fieldNames,
                  origin: parsed.expectedOrigin,
                };
                break;
              }

              // If the operation is ambiguous and could not be reconciled yet, keep it pending
              // (do NOT silently mint/write a second time while outcome is unresolved).
              if (reservedAmbiguous) {
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Capture operation "${parsed.operationId}" remains ambiguous and locked until reconciled`,
                );
              }
            } catch (preCeremonyErr) {
              if (reservedInMemory) {
                releaseInFlightReservation();
              }
              throw preCeremonyErr;
            }

            // 3. Execute element-backed (or document-attributed copy-only) capture inside
            //    an exclusive broker ceremony (automated, zero Vouchflow attestation).
            const unpinCaptureCeremony = this.pinAll(
              "ceremony",
              handle.contextId,
              `capture:${callId}`,
            );
            try {
              result = await this.authority.runExclusiveCeremony(
                {
                  principal: this.principal,
                  sessionId: this.sessionId,
                  contextId: handle.contextId,
                  pageId: handle.pageId,
                  docGen: handle.docGen,
                  kind: "capture",
                },
                async () => {
                  this.assertNotFenced(callSignal);
                  await this.stopActiveShareForCeremony();
                  this.assertNotFenced(callSignal);

                  const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                  this.assertNotFenced(callSignal);
                  const pinnedTarget = pinTargetToLiveFrame(validatedTarget, liveFrame, recipient);

                  let rawValue = "";
                  if (parsed.strategy === "copy_click") {
                    if (typeof this.driver.captureDocumentCopyWrite !== "function") {
                      throw new BrokerRefusal(
                        "capture_unavailable",
                        "Document-attributed copy capture is unavailable on this driver; ambient OS clipboard is never read",
                      );
                    }
                    const copied = await this.driver.captureDocumentCopyWrite(handle, pinnedTarget);
                    if (copied === null || copied.value.length === 0) {
                      throw new BrokerRefusal(
                        "capture_unavailable",
                        "Copy control did not produce a document-attributed clipboard write; ambient OS clipboard is never read",
                      );
                    }
                    rawValue = copied.value;
                  } else {
                    if (typeof this.driver.readCaptureElement !== "function") {
                      throw new BrokerRefusal(
                        "capture_unavailable",
                        "Element-backed capture is unavailable on this driver",
                      );
                    }
                    const read = await this.driver.readCaptureElement(handle, pinnedTarget);
                    rawValue = read.value.trim();
                  }

                  // Immediately register the raw secret for session-wide scrubbing BEFORE
                  // any validation or sink I/O so errors/logs/receipts never leak a byte.
                  if (rawValue.length > 0) {
                    this.authority.ceremonyGate.registerSecretMarker(rawValue);
                  }
                  if (rawValue.length === 0) {
                    throw new BrokerRefusal(
                      "capture_unavailable",
                      "Capture target element contained no value",
                    );
                  }

                  // Reuse `storableCredentials` filter (drops web URLs & truncated fields).
                  const storable = storableCredentials({ [parsed.fieldName]: rawValue });
                  if (storable === null) {
                    throw new BrokerRefusal(
                      "capture_not_storable",
                      "Captured value is not a storable credential (URL, truncated display, or id-only field)",
                    );
                  }

                  // Final live frame/origin verification right before committing to destination.
                  await this.resolveLiveRecipientFrame(handle, recipient);
                  this.assertNotFenced(callSignal);

                  const effectiveCaptureFenceEpoch =
                    captureFenceEpoch !== null && this.activeRevealFences.has(captureFenceEpoch)
                      ? captureFenceEpoch
                      : null;
                  const fieldNames = Object.keys(storable);

                  if (dest.kind === "caller_sink") {
                    if (this.callerCaptureSink !== undefined) {
                      try {
                        const stored = await this.callerCaptureSink.store({
                          operationId: parsed.operationId,
                          name: parsed.name,
                          origin: parsed.expectedOrigin,
                          kind: parsed.kind,
                          ...hints,
                          fields: storable,
                          ...captureMeta,
                          createOnly: true,
                        });
                        this.captureOperations.set(opScopeKey, {
                          status: "committed",
                          entryId: stored.entryId,
                          destination: destinationLabel,
                          fieldNames,
                          origin: parsed.expectedOrigin,
                          paramsFingerprint,
                          fenceEpoch: effectiveCaptureFenceEpoch,
                        });
                        this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                        this.journal?.upsertCaptureOperation({
                          opScopeKey,
                          operationId: parsed.operationId,
                          nameScopeKey,
                          status: "committed",
                          entryId: stored.entryId,
                          destination: destinationLabel,
                          fieldNames,
                          origin: parsed.expectedOrigin,
                          paramsFingerprint,
                        });
                        captureCommittedFenceEpoch = effectiveCaptureFenceEpoch;
                        return {
                          captured: true,
                          ...captureLabelResult,
                          stored: true,
                          created: stored.created ?? true,
                          reconciled: false,
                          operationId: parsed.operationId,
                          entryId: stored.entryId,
                          destination: destinationLabel,
                          fieldNames,
                          origin: parsed.expectedOrigin,
                        };
                      } catch (sinkErr) {
                        if (
                          sinkErr instanceof BrokerRefusal &&
                          sinkErr.code === "credential_already_exists"
                        ) {
                          releaseInFlightReservation();
                          throw sinkErr;
                        }
                        this.captureOperations.set(opScopeKey, {
                          status: "ambiguous",
                          name: parsed.name,
                          origin: parsed.expectedOrigin,
                          destination: destinationLabel,
                          paramsFingerprint,
                          fenceEpoch: effectiveCaptureFenceEpoch,
                        });
                        this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                        this.journal?.upsertCaptureOperation({
                          opScopeKey,
                          operationId: parsed.operationId,
                          nameScopeKey,
                          status: "ambiguous",
                          entryId: null,
                          destination: destinationLabel,
                          fieldNames,
                          origin: parsed.expectedOrigin,
                          paramsFingerprint,
                        });
                        receiptReconciliationRequired = true;
                        throw new BrokerRefusal(
                          "outcome_unknown",
                          `Capture sink acknowledgement ambiguous for operation ${parsed.operationId}; reconcile before retrying`,
                        );
                      }
                    }

                    // Wire-mode caller_sink: deliver exclusively via non-receipt private envelope
                    // consumed & stripped by the trusted `@trusty-squire/mcp/client` SDK.
                    // Never claim `stored: true` and never disarm `preRevealFenceActive` until
                    // the trusted SDK confirms the local sink actually persisted the secret.
                    const confirmToken = randomUUID();
                    this.pendingWireCaptures.set(parsed.operationId, {
                      confirmToken,
                      opScopeKey,
                      nameScopeKey,
                      destination: destinationLabel,
                      fieldNames,
                      origin: parsed.expectedOrigin,
                      name: parsed.name,
                      paramsFingerprint,
                      fenceEpoch: effectiveCaptureFenceEpoch,
                    });
                    callerSinkDelivery = {
                      operationId: parsed.operationId,
                      confirmToken,
                      paramsFingerprint,
                      name: parsed.name,
                      origin: parsed.expectedOrigin,
                      kind: parsed.kind,
                      ...hints,
                      fields: storable,
                      ...captureMeta,
                      createOnly: true,
                      ...(dest.sinkId !== undefined ? { sinkId: dest.sinkId } : {}),
                    };
                    return {
                      captured: true,
                      ...captureLabelResult,
                      stored: false,
                      pendingCallerSink: true,
                      created: false,
                      reconciled: false,
                      operationId: parsed.operationId,
                      destination: destinationLabel,
                      fieldNames,
                      origin: parsed.expectedOrigin,
                    };
                  }

                  // Session-bound Vault provider destination (`squire` / `1password` / `bitwarden`).
                  if (this.vault.capture === undefined) {
                    throw new BrokerRefusal(
                      "vault_capture_not_configured",
                      "Vault capture is not configured on this broker",
                    );
                  }
                  try {
                    const stored = await this.vault.capture({
                      name: parsed.name,
                      origin: parsed.expectedOrigin,
                      kind: parsed.kind,
                      ...hints,
                      fields: storable,
                      ...captureMeta,
                      provider: dest.provider,
                      ...(dest.account !== undefined ? { account: dest.account } : {}),
                      createOnly: true,
                      operationId: providerIdempotencyKey,
                      signal: callSignal,
                    });
                    this.captureOperations.set(opScopeKey, {
                      status: "committed",
                      entryId: stored.entryId,
                      destination: destinationLabel,
                      fieldNames,
                      origin: parsed.expectedOrigin,
                      paramsFingerprint,
                      fenceEpoch: effectiveCaptureFenceEpoch,
                    });
                    this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                    this.journal?.upsertCaptureOperation({
                      opScopeKey,
                      operationId: parsed.operationId,
                      nameScopeKey,
                      status: "committed",
                      entryId: stored.entryId,
                      destination: destinationLabel,
                      fieldNames,
                      origin: parsed.expectedOrigin,
                      paramsFingerprint,
                    });
                    captureCommittedFenceEpoch = effectiveCaptureFenceEpoch;
                    return {
                      captured: true,
                      ...captureLabelResult,
                      stored: true,
                      created: stored.created ?? true,
                      ...(stored.allowedHosts ? { allowedHosts: stored.allowedHosts } : {}),
                      reconciled: false,
                      operationId: parsed.operationId,
                      entryId: stored.entryId,
                      destination: destinationLabel,
                      fieldNames,
                      origin: parsed.expectedOrigin,
                    };
                  } catch (vaultErr) {
                    if (
                      vaultErr instanceof BrokerRefusal &&
                      [
                        "credential_already_exists",
                        "operation_parameter_mismatch",
                        "invalid_arguments",
                        "auth_required",
                        "vault_capture_not_configured",
                        "vault_locked",
                        "provider_unavailable",
                        "account_mismatch",
                      ].includes(vaultErr.code)
                    ) {
                      releaseInFlightReservation();
                      throw vaultErr;
                    }
                    this.captureOperations.set(opScopeKey, {
                      status: "ambiguous",
                      name: parsed.name,
                      origin: parsed.expectedOrigin,
                      destination: destinationLabel,
                      paramsFingerprint,
                      fenceEpoch: effectiveCaptureFenceEpoch,
                    });
                    this.captureCreateOnlyNames.set(nameScopeKey, parsed.operationId);
                    this.journal?.upsertCaptureOperation({
                      opScopeKey,
                      operationId: parsed.operationId,
                      nameScopeKey,
                      status: "ambiguous",
                      entryId: null,
                      destination: destinationLabel,
                      fieldNames,
                      origin: parsed.expectedOrigin,
                      paramsFingerprint,
                    });
                    receiptReconciliationRequired = true;
                    throw new BrokerRefusal(
                      "outcome_unknown",
                      `Vault capture acknowledgement ambiguous for operation ${parsed.operationId}; reconcile before retrying`,
                    );
                  }
                },
              );
            } catch (ceremonyErr) {
              // Release in_flight reservation on deterministic pre-write failures
              // (capture_unavailable, capture_not_storable, target_stale, etc.),
              // while keeping `ambiguous` reservations locked until reconciled!
              releaseInFlightReservation();
              throw ceremonyErr;
            } finally {
              unpinCaptureCeremony();
            }
          } finally {
            // Disarm one-shot pre-reveal fence ONLY when storage committed for THIS reveal's
            // fence epoch; never let a delayed or replayed capture from an earlier reveal lift
            // a newer reveal's fence.
            if (captureCommittedFenceEpoch !== null) {
              this.disarmPreRevealFence(captureCommittedFenceEpoch);
            }
          }
          break;
        }

        case "vault.fetch": {
          const parsed = vaultFetchSchema.parse(rawParams);
          const targetProvider = resolveTargetProvider({
            provider: parsed.provider,
            ref: parsed.credentialId,
          });
          assertValidVaultSelectors(targetProvider, {
            ref: parsed.credentialId,
            account: parsed.account,
          });
          assertSafeVaultFetchUrl(parsed.url);
          if (this.vault.fetch === undefined) {
            throw new BrokerRefusal(
              "vault_fetch_not_configured",
              "Broker vault.fetch provider is not configured",
            );
          }
          const fetched = await this.vault.fetch({
            credentialId: parsed.credentialId,
            url: parsed.url,
            ...(parsed.method !== undefined ? { method: parsed.method } : {}),
            ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
            ...(parsed.body !== undefined ? { body: parsed.body } : {}),
            ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
            ...(parsed.account !== undefined ? { account: parsed.account } : {}),
            signal: callSignal,
          });
          result = this.authority.ceremonyGate.scrubValue(fetched);
          break;
        }

        case "vault.grant": {
          const parsed = vaultGrantSchema.parse(rawParams);
          if (parsed.provider !== undefined) {
            assertVaultProviderId(parsed.provider);
          }
          const { handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.grant",
            );
          }
          if (this.vault.requestApproval === undefined) {
            throw new BrokerRefusal(
              "approval_denied",
              "Approval requests require a privileged broker approval authority",
            );
          }
          const requestedApprovalId = parsed.approvalId ?? `appr_${randomUUID()}`;
          receiptApprovalId = requestedApprovalId;
          // Pin BEFORE `requestApproval` starts so a slow first approval call
          // cannot be reaped mid-flight by an ephemeral idle TTL.
          const unpinInFlightGrant = this.pinAll("ceremony", handle.contextId, `grant:${callId}`);
          try {
            const decision = await this.vault.requestApproval({
              approvalId: requestedApprovalId,
              explicitApprovalId: parsed.approvalId !== undefined,
              kind: parsed.kind,
              ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
              ...(parsed.account !== undefined ? { account: parsed.account } : {}),
              principal: { ...this.principal },
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              topOrigin: parsed.topOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              ...(parsed.frameId !== undefined ? { frameId: parsed.frameId } : {}),
              ...(parsed.frameDocGen !== undefined
                ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                : {}),
              ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
              signal: callSignal,
            });
            this.assertNotFenced(callSignal);
            if (!decision.approved) {
              if (decision.pending === true) {
                const pendingId = decision.approvalId ?? requestedApprovalId;
                const explicitExpiresAt =
                  typeof decision.expiresAt === "string" &&
                  Number.isFinite(Date.parse(decision.expiresAt))
                    ? decision.expiresAt
                    : undefined;
                const approvalExpiresAt =
                  explicitExpiresAt ?? new Date(Date.now() + 10 * 60_000).toISOString();
                const receiptApprovalKind: BrokerCallReceipt["approvalKind"] =
                  parsed.kind === "payment" ? "payment" : undefined;
                receiptApprovalId = pendingId;
                // Transfer custody from the in-flight pin to the bounded pending
                // approval pin BEFORE `finally` releases `unpinInFlightGrant`.
                this.holdPendingApprovalPin(pendingId, handle.contextId);
                const pendingResult = {
                  approved: false,
                  status: "approval_pending",
                  approvalId: pendingId,
                  ...(explicitExpiresAt !== undefined ? { expiresAt: explicitExpiresAt } : {}),
                  ...(decision.approvalUrl !== undefined
                    ? { approvalUrl: decision.approvalUrl }
                    : {}),
                  ...(decision.message !== undefined ? { message: decision.message } : {}),
                };
                const scrubbedPending = this.authority.ceremonyGate.scrubValue(pendingResult);
                const receipt = recordReceipt("ok", {
                  code: "approval_pending",
                  ...(decision.message !== undefined ? { message: decision.message } : {}),
                  ...(receiptApprovalKind !== undefined
                    ? { approvalKind: receiptApprovalKind }
                    : {}),
                  approvalExpiresAt,
                });
                return { ok: true, result: scrubbedPending, receipt };
              }
              this.releasePendingApprovalPin(requestedApprovalId);
              if (decision.approvalId !== undefined) {
                this.releasePendingApprovalPin(decision.approvalId);
              }
              throw new BrokerRefusal(
                decision.code ?? "approval_denied",
                decision.message ?? "Approval request denied by broker authority",
              );
            }
            const approvalId = decision.approvalId ?? requestedApprovalId;
            this.releasePendingApprovalPin(requestedApprovalId);
            this.releasePendingApprovalPin(approvalId);
            receiptApprovalId = approvalId;
            const detailWithTerms =
              decision.checkoutTerms !== undefined
                ? { ...(parsed.detail ?? {}), signedCheckoutTerms: decision.checkoutTerms }
                : parsed.detail;
            const rec = this.journal.recordApproval({
              approvalId,
              kind: parsed.kind,
              authorizedBy: "broker_authority",
              binding: {
                principal: this.principal,
                accountId: this.currentAccountId(),
                contextId: handle.contextId,
                pageId: handle.pageId,
                docGen: handle.docGen,
                topOrigin: parsed.topOrigin,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
                ...(parsed.frameId !== undefined ? { frameId: parsed.frameId } : {}),
                ...(parsed.frameDocGen !== undefined
                  ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                  : {}),
              },
              ...(detailWithTerms !== undefined ? { detail: detailWithTerms } : {}),
            });
            this.recordedApprovalIds.add(rec.approvalId);
            result = {
              approved: true,
              approvalId: rec.approvalId,
              status: rec.status,
              topOrigin: rec.topOrigin,
              recipientFrameOrigin: rec.recipientFrameOrigin,
              ...(rec.frameId !== null ? { frameId: rec.frameId } : {}),
              ...(decision.approvalUrl !== undefined ? { approvalUrl: decision.approvalUrl } : {}),
              ...(decision.checkoutTerms !== undefined
                ? { checkoutTerms: decision.checkoutTerms }
                : {}),
            };
          } finally {
            unpinInFlightGrant();
          }
          break;
        }

        case "vault.revoke": {
          const parsed = vaultRevokeSchema.parse(rawParams);
          receiptApprovalId = parsed.approvalId;
          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.revoke",
            );
          }
          this.journal.revokeApproval(
            parsed.approvalId,
            this.principal,
            parsed.reason ?? "revoked_by_owner",
          );
          this.releasePendingApprovalPin(parsed.approvalId);
          this.recordedApprovalIds.delete(parsed.approvalId);
          result = { revoked: true, approvalId: parsed.approvalId };
          break;
        }

        case "vault.reveal": {
          const parsed = vaultRevealSchema.parse(rawParams);
          const ref = parsed.ref ?? parsed.credentialId!;
          resolveTargetProvider({
            provider: parsed.provider,
            ref,
          });
          if (parsed.approvalId !== undefined) receiptApprovalId = parsed.approvalId;
          if (this.vault.reveal === undefined) {
            throw new BrokerRefusal(
              "reveal_requires_approval",
              "Direct secret reveal is gated and unavailable without explicit human approval",
            );
          }
          const revealed = await this.vault.reveal({
            ref,
            reason: parsed.reason,
            ...(parsed.field !== undefined ? { field: parsed.field } : {}),
            ...(parsed.approvalId !== undefined ? { approvalId: parsed.approvalId } : {}),
            ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
            ...(parsed.account !== undefined ? { account: parsed.account } : {}),
            signal: callSignal,
          });
          if (revealed.status === "approval_pending") {
            const explicitExpiresAt =
              typeof revealed.expiresAt === "string" &&
              Number.isFinite(Date.parse(revealed.expiresAt))
                ? revealed.expiresAt
                : undefined;
            const approvalExpiresAt =
              explicitExpiresAt ?? new Date(Date.now() + 10 * 60_000).toISOString();
            receiptApprovalId = revealed.approvalId;
            const pendingResult = {
              status: "approval_pending" as const,
              approvalId: revealed.approvalId,
              approvalUrl: revealed.approvalUrl,
              ...(explicitExpiresAt !== undefined ? { expiresAt: explicitExpiresAt } : {}),
            };
            const receipt = recordReceipt("ok", {
              code: "approval_pending",
              message: `Passkey approval required (${revealed.approvalId}): ${revealed.approvalUrl}`,
              approvalKind: "credential_fetch",
              approvalExpiresAt,
            });
            return { ok: true, result: pendingResult, receipt };
          }
          if (revealed.status === "denied") {
            throw new BrokerRefusal(
              revealed.code ?? "reveal_requires_approval",
              revealed.message ?? "Secret reveal denied",
            );
          }
          const receipt = recordReceipt("ok");
          return {
            ok: true,
            result: { value: revealed.value, receiptId: receipt.callId },
            receipt,
          };
        }
      }

      const scrubbedResult = this.authority.ceremonyGate.scrubValue(result);
      const receipt = recordReceipt("ok");
      return {
        ok: true,
        result: scrubbedResult,
        receipt,
        ...(callerSinkDelivery !== undefined ? { callerSinkDelivery } : {}),
        ...(callerSinkReconcile !== undefined ? { callerSinkReconcile } : {}),
      };
    } catch (error) {
      if (error instanceof z.ZodError) {
        const message = this.authority.ceremonyGate.scrubValue(
          `Invalid RPC arguments for ${method}: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
        const receipt = recordReceipt("refused", { code: "invalid_arguments", message });
        return { ok: false, error: { code: "invalid_arguments", message }, receipt };
      }
      if (error instanceof BrokerRefusal) {
        const status: BrokerCallReceipt["status"] =
          error.code === "outcome_unknown"
            ? "outcome_unknown"
            : error.code === "frame_replaced_mid_fill"
              ? "aborted"
              : error.code === "vault_locked"
                ? "needs_owner_action"
                : "refused";
        if (error.dispatched === false && receiptDispatchCount === undefined) {
          receiptDispatchCount = 0;
        }
        if (
          error.code === "outcome_unknown" ||
          error.dispatched === true ||
          ((error.code === "ceremony_active" || error.code === "ceremony_drain_timeout") &&
            error.dispatched !== false)
        ) {
          receiptReconciliationRequired = true;
        }
        const scrubbedMessage = this.authority.ceremonyGate.scrubValue(error.message);
        const receipt = recordReceipt(status, {
          code: error.code,
          message: scrubbedMessage,
          ...(status === "needs_owner_action" ? { reason: error.code } : {}),
        });
        return { ok: false, error: { code: error.code, message: scrubbedMessage }, receipt };
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = this.authority.ceremonyGate.scrubValue(rawMessage);
      const code =
        rawMessage.startsWith("target_stale") || rawMessage.startsWith("stale_ref")
          ? "target_stale"
          : rawMessage.startsWith("target_occluded")
            ? "target_occluded"
            : "broker_execution_failed";
      const receipt = recordReceipt("refused", { code, message });
      return { ok: false, error: { code, message }, receipt };
    } finally {
      composedSignal.dispose();
    }
  }
}

function extractObservedChallengeText(capture: unknown, title?: string): string {
  const parts: string[] = [];
  let total = 0;
  const MAX_CHARS = 8_000;
  const push = (value: unknown): void => {
    if (typeof value !== "string" || total >= MAX_CHARS) return;
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    const slice = trimmed.slice(0, MAX_CHARS - total);
    parts.push(slice);
    total += slice.length + 1;
  };
  push(title);
  const visited = new Set<unknown>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 20 || total >= MAX_CHARS || node === null || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    push(obj.text);
    push(obj.bodyText);
    push(obj.value);
    push(obj.label);
    push(obj.name);
    push(obj.accessibleName);
    if (obj.root !== undefined) walk(obj.root, depth + 1);
    if (obj.elements !== undefined) walk(obj.elements, depth + 1);
    if (obj.children !== undefined) walk(obj.children, depth + 1);
  };
  walk(capture, 0);
  return parts.join(" ");
}

function resolveGoogleChallengeService(url: string, title?: string): string {
  const clean = (raw: string | null | undefined): string | null => {
    if (raw === null || raw === undefined) return null;
    const trimmed = raw.trim().slice(0, 120);
    if (trimmed.length === 0) return null;
    return /^[\p{L}\p{N} ._()+&'/-]+$/u.test(trimmed) ? trimmed : null;
  };
  try {
    const parsed = new URL(url);
    const continueParam = parsed.searchParams.get("continue") ?? parsed.searchParams.get("redirect_uri");
    if (continueParam !== null) {
      try {
        const host = new URL(continueParam).hostname.replace(/^www\./, "");
        const candidate = clean(host);
        if (candidate !== null && !/accounts\.google\.com$/i.test(candidate)) return candidate;
      } catch {
        // Ignore malformed continue param.
      }
    }
  } catch {
    // Ignore malformed url.
  }
  return clean(title) ?? "Google";
}
