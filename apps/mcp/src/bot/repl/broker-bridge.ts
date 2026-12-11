import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { composeOperatorSignals } from "../request-cancellation.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  type ClickMethod,
  type DocumentGeneration,
  type FrameTarget,
  type OpaqueContextId,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageId,
  type OpaquePageInfo,
  type PageHandle,
  type ReplDriverBackend,
} from "../driver/types.js";
import type { BrokerAuthority, BrokerPrincipal } from "../broker/authority.js";
import type { SessionReapPinKind } from "../broker/custody.js";
import type {
  BrokerCallReceipt,
  BrokerOtpCandidateSummary,
  BrokerRpcMethod,
} from "../broker/protocol.js";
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
import { BrokerRefusal } from "../broker/refusal.js";
import {
  assertValidVaultSelectors,
  assertVaultProviderId,
  resolveTargetProvider,
  type VaultProviderId,
} from "../vault/types.js";
import { provenPreDispatchMutationFailure } from "../mutation-dispatch-evidence.js";
import { MacOsMessagesOtpError, type BrokerApprovedOtpSelection } from "../otp/types.js";
import { containsForbiddenCardToken, opaqueDriverTargetSchema } from "./protocol.js";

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
  readonly accountId?: string | null;
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen: DocumentGeneration;
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly frameId?: string;
  readonly frameDocGen?: DocumentGeneration;
  /** Broker-verified challenge start time (epoch ms) for `kind: "otp"`. */
  readonly challengeStart?: number;
  /** Broker-canonicalized recipient field target key for `kind: "otp"`. */
  readonly recipientFieldKey?: string;
  readonly detail?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface VaultApprovalDecision {
  readonly approved: boolean;
  readonly pending?: boolean;
  readonly approvalId?: string;
  readonly approvalUrl?: string;
  readonly checkoutTerms?: VaultSignedCheckoutTerms;
  /** Broker-authorized OTP candidate messageId chosen by the owner for `kind: "otp"`. */
  readonly selectedMessageId?: string;
  readonly code?: string;
  readonly message?: string;
}

export type VaultOtpChannel = "macos_messages" | "sms" | "email" | "totp" | "auto";

export interface VaultOtpResolveContext {
  readonly accountId?: string | null;
  readonly service?: string;
  readonly channel?: VaultOtpChannel;
  readonly timeoutMs?: number;
  readonly challengeStart?: number;
  readonly ownerApprovedSelection?: BrokerApprovedOtpSelection;
  readonly signal?: AbortSignal;
}

export interface VaultOtpSecret {
  readonly code: string;
  readonly messageId?: string;
  readonly senderLabel?: string;
  readonly receivedAtMs?: number;
  readonly markDelivering?: () => void;
  readonly commit?: () => void;
  readonly release?: () => void;
}

/**
 * Broker-side vault provider. Secret resolution and approval authorization run
 * ONLY inside the privileged broker process and never cross the REPL IPC bridge.
 */
export interface ReplVaultProvider {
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
    context?: VaultOtpResolveContext,
  ): Promise<VaultOtpSecret | null>;
  resolveCardSecret(cardId: string, approvalId: string): Promise<VaultCardSecret | null>;
  requestApproval?(request: VaultApprovalRequest): Promise<VaultApprovalDecision>;
  capture?(params: {
    name: string;
    origin: string;
    kind: "login" | "api_key" | "note";
    fields?: Record<string, string>;
    provider?: string;
    account?: string;
    signal?: AbortSignal;
  }): Promise<{ entryId: string; stored: true; provider?: VaultProviderId }>;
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
    | { status: "approval_pending"; approvalId: string; approvalUrl: string }
    | { status: "revealed"; value: string }
    | { status: "denied"; code?: string; message?: string }
  >;
}

export interface ReplLiveShareProvider {
  startShare(params: {
    handle: PageHandle & { readonly docGen: DocumentGeneration };
    reason?: string;
    foreground?: boolean;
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
}

export interface ReplBrokerBridgeOptions {
  authority: BrokerAuthority;
  sessionId: string;
  principal: BrokerPrincipal;
  driver: ReplDriverBackend;
  vault: ReplVaultProvider;
  liveShare?: ReplLiveShareProvider;
  /** Optional human/agent share input arbitration hook (reuses `withAgentShareControl`). */
  withAgentAction?: <T>(action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  onPinSession?: (kind: SessionReapPinKind, pinId?: string) => () => void;
  onTouchSession?: () => void;
  defaultEphemeralIdleTtlMs?: number;
  /** Maximum lifetime in ms for a pending approval pin before an abandoned approval unpins (default 10m). */
  pendingApprovalPinTtlMs?: number;
  journal?: CeremonyJournal;
  getAccountId?: () => string | null;
}

export const DEFAULT_PENDING_APPROVAL_PIN_TTL_MS = 10 * 60_000;

export interface RpcDispatchResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly receipt: BrokerCallReceipt;
}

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
const screenshotSchema = z.object({ ...pageScopedBase }).strict();
const observeSchema = z
  .object({
    ...pageScopedBase,
    settlePage: z.boolean().optional(),
    mode: z.enum(["ax", "full"]).optional(),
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

const vaultOtpSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    sourceId: z.string().min(1).optional(),
    service: z.string().min(1).max(128).optional(),
    channel: z.enum(["macos_messages", "sms", "email", "totp", "auto"]).optional(),
    timeoutMs: z.number().int().min(0).max(120_000).optional(),
    challengeStart: z.number().int().nonnegative().optional(),
    approvalId: z.string().min(1).optional(),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    target: opaqueDriverTargetSchema,
    submitTarget: opaqueDriverTargetSchema.optional(),
  })
  .strict();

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
    framePath: z.string().min(1),
    frameDocGen: z.number().int().nonnegative(),
    amountCents: z.number().int().nonnegative().optional(),
    currency: z.string().min(3).max(8).optional(),
    merchant: z.string().min(1).optional(),
    fields: z
      .object({
        panTarget: opaqueDriverTargetSchema,
        cvvTarget: opaqueDriverTargetSchema,
        expMonthTarget: opaqueDriverTargetSchema.optional(),
        expYearTarget: opaqueDriverTargetSchema.optional(),
        holderTarget: opaqueDriverTargetSchema.optional(),
        submitTarget: opaqueDriverTargetSchema,
      })
      .strict(),
  })
  .strict();

const vaultCaptureSchema = z
  .object({
    name: z.string().min(1),
    origin: z.string().min(1),
    kind: z.enum(["login", "api_key", "note"]).default("note"),
    fields: z.record(z.string()).optional(),
    provider: z.string().min(1).optional(),
    account: z.string().min(1).optional(),
  })
  .strict();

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

/**
 * Produce a canonical, stable string identifying the exact recipient field
 * target after frame pinning so OTP owner approvals are strictly bound to one
 * recipient input within the active document.
 */
export function canonicalizeOtpRecipientTarget(target: OpaqueDriverTarget): string {
  if (target.kind === "selector") {
    return JSON.stringify({ kind: "selector", selector: target.selector });
  }
  if (target.kind === "ref") {
    return JSON.stringify({ kind: "ref", ref: target.ref });
  }
  return JSON.stringify({
    kind: "frame",
    frameId: target.frame.frameId ?? null,
    framePath: target.frame.framePath ?? null,
    frameOrigin: target.frame.frameOrigin ?? null,
    frameDocGen: target.frame.frameDocGen ?? null,
    selector: target.selector,
  });
}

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
    throw new BrokerRefusal("stale_ref", `Opaque ref target ${label} is unknown or stale`);
  }
  assertFrameMatchesRecipient(label, stored.frame, recipient);
  if (stored.frame !== undefined) {
    return { kind: "frame", frame: stored.frame, selector: stored.selector };
  }
  return { kind: "selector", selector: stored.selector };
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

/**
 * Privileged broker-side RPC dispatcher for an unprivileged REPL worker.
 */
export class ReplBrokerBridge {
  private readonly authority: BrokerAuthority;
  private readonly sessionId: string;
  private principal: BrokerPrincipal;
  private readonly driver: ReplDriverBackend;
  private readonly vault: ReplVaultProvider;
  private readonly liveShare?: ReplLiveShareProvider;
  private readonly withAgentAction?: <T>(
    action: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  private readonly onPinSession?: (kind: SessionReapPinKind, pinId?: string) => () => void;
  private readonly onTouchSession?: () => void;
  private readonly defaultEphemeralIdleTtlMs?: number;
  private readonly pendingApprovalPinTtlMs: number;
  private readonly journal?: CeremonyJournal;
  private readonly getAccountIdFn: () => string | null;
  private readonly inFlightApprovals = new Map<string, BrokerRpcMethod>();
  private readonly disconnectedApprovals = new Set<string>();
  private readonly recordedApprovalIds = new Set<string>();
  private readonly ephemeralContextReaper = new EphemeralIdleReaper();
  private readonly activeSharePins = new Map<string, () => void>();
  private readonly lastLoginChallengeByPage = new Map<
    string,
    { readonly origin: string; readonly startedAtMs: number }
  >();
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
    if (options.liveShare !== undefined) this.liveShare = options.liveShare;
    if (options.withAgentAction !== undefined) this.withAgentAction = options.withAgentAction;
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
    const unpin = this.activeSharePins.get(sharePinId);
    if (unpin !== undefined) {
      this.activeSharePins.delete(sharePinId);
      unpin();
    }
    if (this.activeSharePins.size === 0) {
      this.shareActive = false;
    }
  }

  private runAgentBrowserAction<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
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

    const recordReceipt = (
      status: BrokerCallReceipt["status"],
      extra?: {
        code?: string;
        message?: string;
        reason?: string;
        shareUrl?: string;
        otpCandidates?: readonly BrokerOtpCandidateSummary[];
      },
    ): BrokerCallReceipt => {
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
      const scrubbedOtpCandidates =
        extra?.otpCandidates !== undefined
          ? this.authority.ceremonyGate.scrubValue(
              extra.otpCandidates.map((c) => ({
                messageId: c.messageId,
                senderLabel: c.senderLabel,
                relativeAgeMs: c.relativeAgeMs,
              })),
            )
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
        ...(receiptSubmitIntentId !== undefined ? { submitIntentId: receiptSubmitIntentId } : {}),
        ...(receiptDispatchCount !== undefined ? { dispatchCount: receiptDispatchCount } : {}),
        ...(receiptReconciliationRequired !== undefined
          ? { reconciliationRequired: receiptReconciliationRequired }
          : {}),
        ...(scrubbedCode !== undefined ? { code: scrubbedCode } : {}),
        ...(scrubbedMessage !== undefined ? { message: scrubbedMessage } : {}),
        ...(scrubbedReason !== undefined ? { reason: scrubbedReason } : {}),
        ...(extra?.shareUrl !== undefined ? { shareUrl: extra.shareUrl } : {}),
        ...(scrubbedOtpCandidates !== undefined ? { otpCandidates: scrubbedOtpCandidates } : {}),
      };
      this.receipts.push(receipt);
      return receipt;
    };

    try {
      this.assertNotFenced(callSignal);
      if (method !== "page.stopShare" && method !== "page.shareStatus") {
        this.onTouchSession?.();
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
                url: p.url,
                origin: p.origin,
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
                url: current.url,
                origin: current.origin,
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
              await this.runAgentBrowserAction(
                () => this.driver.navigate(parsed.url, handle),
                signal,
              );
              this.assertNotFenced(signal);
              const updated = (await this.driver.listPages()).find(
                (p) => p.handle.pageId === handle.pageId,
              );
              if (updated !== undefined) {
                this.authority.updateHandleGeneration(
                  this.sessionId,
                  updated.handle.pageId,
                  updated.handle.docGen,
                  updated.origin,
                );
                receiptDocGen = updated.handle.docGen;
                if (typeof this.driver.attemptLocalCaptcha === "function") {
                  const captcha = await this.driver.attemptLocalCaptcha(updated.handle);
                  if (captcha.status === "needs_owner_action") {
                    return {
                      __needsOwnerAction: true as const,
                      status: "needs_owner_action" as const,
                      reason: captcha.reason,
                      kind: captcha.kind,
                      attempts: captcha.attempts,
                      frameUrl: captcha.frameUrl,
                      contextId: updated.handle.contextId,
                      pageId: updated.handle.pageId,
                      docGen: updated.handle.docGen,
                      url: updated.url,
                      origin: updated.origin,
                    };
                  }
                }
                return {
                  contextId: updated.handle.contextId,
                  pageId: updated.handle.pageId,
                  docGen: updated.handle.docGen,
                  url: updated.url,
                  origin: updated.origin,
                };
              }
              receiptDocGen = handle.docGen;
              return { navigated: true };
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
              attempts: number;
              frameUrl: string;
              contextId: string;
              pageId: string;
              docGen: number;
              url: string;
              origin: string;
            };
            const receipt = recordReceipt("needs_owner_action", {
              code: "needs_owner_action",
              reason: ownerAction.reason,
              message: ownerAction.reason,
            });
            const payload = this.authority.ceremonyGate.scrubValue({
              status: "needs_owner_action" as const,
              reason: ownerAction.reason,
              kind: ownerAction.kind,
              attempts: ownerAction.attempts,
              frameUrl: ownerAction.frameUrl,
              contextId: ownerAction.contextId,
              pageId: ownerAction.pageId,
              docGen: ownerAction.docGen,
              url: ownerAction.url,
              origin: ownerAction.origin,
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
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const target = normalizeTarget(parsed.target);
              await this.runAgentBrowserAction(
                () =>
                  this.driver.click({ ...target, method: parsed.method as ClickMethod }, handle),
                signal,
              );
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { clicked: true };
            },
            { serialize: true, signal: callSignal },
          );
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
              const image = await this.driver.screenshot(handle);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { image: this.authority.ceremonyGate.scrubValue(image) };
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.observe": {
          const parsed = observeSchema.parse(rawParams);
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
              const capture = await this.driver.observe(handle, parsed.settlePage, parsed.mode);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return this.authority.ceremonyGate.scrubValue(capture);
            },
            { serialize: false, signal: callSignal },
          );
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
              const { handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;

              // Pin BEFORE tunnel/share startup so idle reaping cannot close an
              // ephemeral session or context while startup is in progress.
              const sharePinId = `share:${handle.pageId}:${callId}`;
              const unpinShare = this.pinAll("share", handle.contextId, sharePinId);
              this.activeSharePins.set(sharePinId, unpinShare);

              let endedExternally = false;
              let rolledBack = false;
              const rollbackShare = async (): Promise<void> => {
                if (rolledBack) return;
                rolledBack = true;
                this.releaseSharePin(sharePinId);
                await this.liveShare!.stopShare({ handle }).catch(() => undefined);
              };

              try {
                const startPromise = this.liveShare!.startShare({
                  handle,
                  ...(parsed.reason !== undefined && parsed.reason.trim().length > 0
                    ? { reason: parsed.reason.trim() }
                    : {}),
                  ...(parsed.foreground === true ? { foreground: true } : {}),
                  signal,
                  onEnded: () => {
                    endedExternally = true;
                    this.releaseSharePin(sharePinId);
                  },
                });
                const shared = await new Promise<{
                  url: string;
                  expiresAt: string;
                  control: "agent" | "human";
                  foreground?: {
                    tabActivated: boolean;
                    focused: boolean;
                    mode: "headed" | "headless" | "remote" | "unknown";
                  };
                }>((resolveShare, rejectShare) => {
                  const onAbort = (): void => {
                    // Release the pin immediately and roll back the share both
                    // now and if `startPromise` resolves after cancellation.
                    void rollbackShare();
                    void startPromise.then(
                      () => this.liveShare!.stopShare({ handle }).catch(() => undefined),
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
                  this.authority.ceremonyGate.assertCeremonyEpochUnchanged(
                    epochBefore,
                    "page.share",
                  );
                  this.assertNotFenced(signal);
                }
                if (endedExternally) {
                  this.releaseSharePin(sharePinId);
                  throw new BrokerRefusal(
                    "live_share_ended",
                    "Live share ended before startup completed",
                  );
                }
                this.shareActive = true;
                return { handle, shared };
              } catch (error) {
                this.releaseSharePin(sharePinId);
                throw error;
              }
            },
            { serialize: true, signal: callSignal },
          );
          const trimmedReason = parsed.reason?.trim();
          const reason =
            trimmedReason !== undefined && trimmedReason.length > 0
              ? trimmedReason
              : "owner_action_required";
          const receipt = recordReceipt("needs_owner_action", {
            code: "needs_owner_action",
            message: reason,
            reason,
            shareUrl: shareOut.shared.url,
          });
          const payload = this.authority.ceremonyGate.scrubValue({
            status: "needs_owner_action" as const,
            reason,
            shareUrl: shareOut.shared.url,
            url: shareOut.shared.url,
            expiresAt: shareOut.shared.expiresAt,
            control: shareOut.shared.control,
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
          result = { active: live };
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
              return await this.driver.answerPendingDialog(handle, parsed.action, {
                ...(parsed.dialogId !== undefined ? { dialogId: parsed.dialogId } : {}),
                ...(parsed.promptText !== undefined ? { promptText: parsed.promptText } : {}),
              });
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
              const loginChallengeStartedAtMs = Date.now();
              const { liveFrame: initialFrame } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
              this.assertNotFenced(callSignal);
              this.lastLoginChallengeByPage.set(handle.pageId, {
                origin: pageInfo.origin,
                startedAtMs: loginChallengeStartedAtMs,
              });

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

        case "vault.otp": {
          const parsed = vaultOtpSchema.parse(rawParams);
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
          const otpTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "target",
            normalizeTarget(parsed.target),
            recipient,
          );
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

          const unpinOtpCeremony = this.pinAll("ceremony", handle.contextId, `otp:${callId}`);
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
              this.assertNotFenced(callSignal);
              await this.stopActiveShareForCeremony();
              this.assertNotFenced(callSignal);

              // Validate and pin the live recipient BEFORE polling or reserving an OTP
              // so a stale page or replaced frame never burns a code and `topOrigin`
              // is broker-verified against the live browser target.
              const { livePage: prePollPage, liveFrame: prePollFrame } =
                await this.resolveLiveRecipientFrame(handle, recipient);
              this.assertNotFenced(callSignal);
              const pinnedPrePollTarget = pinTargetToLiveFrame(otpTarget, prePollFrame, recipient);
              const prePollRecipientFieldKey = canonicalizeOtpRecipientTarget(pinnedPrePollTarget);

              // Default `challengeStart` to the broker-observed `vault.login` start
              // time on this page/origin when the caller omits it, while honoring any
              // explicit caller `challengeStart` (e.g. a phone signup code requested
              // prior to a same-origin `vault.login`).
              const activeLogin = this.lastLoginChallengeByPage.get(handle.pageId);
              const boundChallengeStart =
                parsed.challengeStart ??
                (activeLogin !== undefined && activeLogin.origin === prePollPage.origin
                  ? activeLogin.startedAtMs
                  : undefined);

              let ownerApprovedSelection: BrokerApprovedOtpSelection | undefined;
              let expectedApprovedRecipientFieldKey: string | undefined;
              if (parsed.approvalId !== undefined) {
                receiptApprovalId = parsed.approvalId;
                if (this.journal === undefined) {
                  throw new BrokerRefusal(
                    "journal_unavailable",
                    "Durable ceremony WAL journal is required for approved vault.otp",
                  );
                }
                const verified = this.journal.verifyPendingApproval({
                  approvalId: parsed.approvalId,
                  kind: "otp",
                  binding: {
                    principal: this.principal,
                    accountId: this.currentAccountId(),
                    contextId: handle.contextId,
                    pageId: handle.pageId,
                    docGen: handle.docGen,
                    topOrigin: prePollPage.origin,
                    recipientFrameOrigin: recipient.recipientFrameOrigin,
                    ...(prePollFrame !== null ? { frameId: prePollFrame.frameId } : {}),
                    frameDocGen: recipient.frameDocGen,
                  },
                });
                if (!verified.ok) {
                  receiptDispatchCount = verified.record?.dispatchCount ?? 0;
                  receiptReconciliationRequired = verified.reason === "outcome_unknown";
                  throw new BrokerRefusal(verified.reason, verified.message);
                }
                const approvalDetail = verified.record.receipt.detail;
                const selectedMessageId = approvalDetail?.ownerSelectedMessageId;
                if (typeof selectedMessageId !== "string" || selectedMessageId.trim().length === 0) {
                  throw new BrokerRefusal(
                    "approval_required",
                    `OTP approval ${parsed.approvalId} does not contain a broker-authorized owner message selection`,
                  );
                }
                const approvedChallengeStart = approvalDetail?.boundChallengeStart;
                if (
                  typeof approvedChallengeStart !== "number" ||
                  !Number.isInteger(approvedChallengeStart) ||
                  boundChallengeStart === undefined ||
                  approvedChallengeStart !== boundChallengeStart
                ) {
                  throw new BrokerRefusal(
                    "binding_mismatch",
                    `OTP approval ${parsed.approvalId} challengeStart does not match current challenge`,
                  );
                }
                const approvedRecipientFieldKey = approvalDetail?.boundRecipientFieldKey;
                if (
                  typeof approvedRecipientFieldKey !== "string" ||
                  approvedRecipientFieldKey.length === 0 ||
                  approvedRecipientFieldKey !== prePollRecipientFieldKey
                ) {
                  throw new BrokerRefusal(
                    "binding_mismatch",
                    `OTP approval ${parsed.approvalId} recipient target field does not match current target`,
                  );
                }
                expectedApprovedRecipientFieldKey = approvedRecipientFieldKey;
                ownerApprovedSelection = {
                  approvalId: parsed.approvalId,
                  messageId: selectedMessageId.trim(),
                };
              }

              const otp = await this.vault.resolveOtpSecret(
                parsed.sourceId,
                prePollPage.origin,
                {
                  accountId: this.currentAccountId(),
                  ...(parsed.service !== undefined ? { service: parsed.service } : {}),
                  ...(parsed.channel !== undefined ? { channel: parsed.channel } : {}),
                  ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
                  ...(boundChallengeStart !== undefined
                    ? { challengeStart: boundChallengeStart }
                    : {}),
                  ...(ownerApprovedSelection !== undefined ? { ownerApprovedSelection } : {}),
                  signal: callSignal,
                },
              );
              if (otp === null) {
                throw new BrokerRefusal("otp_unavailable", "No OTP code available for origin");
              }
              this.authority.ceremonyGate.registerSecretMarker(otp.code);

              // Revalidate live recipient after polling, perform an ownership-checked
              // `reserved -> delivering` transition (and consume any owner OTP approval)
              // strictly BEFORE typing. Release ONLY on confirmed pre-write failures.
              let pinnedOtpTarget: OpaqueDriverTarget;
              let approvalConsumed = false;
              try {
                this.assertNotFenced(callSignal);
                const { livePage, liveFrame } = await this.resolveLiveRecipientFrame(
                  handle,
                  recipient,
                );
                this.assertNotFenced(callSignal);
                pinnedOtpTarget = pinTargetToLiveFrame(otpTarget, liveFrame, recipient);
                if (
                  expectedApprovedRecipientFieldKey !== undefined &&
                  canonicalizeOtpRecipientTarget(pinnedOtpTarget) !==
                    expectedApprovedRecipientFieldKey
                ) {
                  throw new BrokerRefusal(
                    "binding_mismatch",
                    `OTP approval ${parsed.approvalId ?? ""} recipient target field changed before typing`,
                  );
                }
                if (this.journal !== undefined && parsed.approvalId !== undefined) {
                  const recheck = this.journal.verifyPendingApproval({
                    approvalId: parsed.approvalId,
                    kind: "otp",
                    binding: {
                      principal: this.principal,
                      accountId: this.currentAccountId(),
                      contextId: handle.contextId,
                      pageId: handle.pageId,
                      docGen: handle.docGen,
                      topOrigin: livePage.origin,
                      recipientFrameOrigin: recipient.recipientFrameOrigin,
                      ...(liveFrame !== null ? { frameId: liveFrame.frameId } : {}),
                      frameDocGen: recipient.frameDocGen,
                    },
                  });
                  if (!recheck.ok) {
                    receiptDispatchCount = recheck.record?.dispatchCount ?? 0;
                    receiptReconciliationRequired = recheck.reason === "outcome_unknown";
                    throw new BrokerRefusal(recheck.reason, recheck.message);
                  }
                }
                otp.markDelivering?.();
                if (this.journal !== undefined && parsed.approvalId !== undefined) {
                  const consumed = this.journal.consumeApprovalAndRecordIntent({
                    approvalId: parsed.approvalId,
                    kind: "otp",
                    submitIntentId: `otp:${callId}`,
                    binding: {
                      principal: this.principal,
                      accountId: this.currentAccountId(),
                      contextId: handle.contextId,
                      pageId: handle.pageId,
                      docGen: handle.docGen,
                      topOrigin: livePage.origin,
                      recipientFrameOrigin: recipient.recipientFrameOrigin,
                      ...(liveFrame !== null ? { frameId: liveFrame.frameId } : {}),
                      frameDocGen: recipient.frameDocGen,
                    },
                    ...(ownerApprovedSelection !== undefined
                      ? { detail: { ownerSelectedMessageId: ownerApprovedSelection.messageId } }
                      : {}),
                  });
                  if (!consumed.ok) {
                    receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                    receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                    throw new BrokerRefusal(consumed.reason, consumed.message);
                  }
                  approvalConsumed = true;
                  receiptDispatchCount = consumed.record.dispatchCount;
                  this.recordedApprovalIds.delete(parsed.approvalId);
                }
              } catch (preWriteErr) {
                if (
                  !(preWriteErr instanceof BrokerRefusal && preWriteErr.code === "otp_reservation_lost")
                ) {
                  otp.release?.();
                }
                throw preWriteErr;
              }

              try {
                await this.driver.type(pinnedOtpTarget, otp.code, true, handle);
              } catch (typeErr) {
                if (provenPreDispatchMutationFailure(typeErr) !== null) {
                  // Driver positively proved zero characters were dispatched.
                  otp.release?.();
                  if (approvalConsumed && this.journal !== undefined && parsed.approvalId !== undefined) {
                    this.journal.markSettled(parsed.approvalId, "aborted", {
                      reason: "proven_pre_dispatch_failure",
                    });
                  }
                } else {
                  // Characters may already have been written before throwing: fail closed
                  // by finalizing single-use consumption so the code can never be reused.
                  otp.commit?.();
                  if (approvalConsumed && this.journal !== undefined && parsed.approvalId !== undefined) {
                    this.journal.markSettled(parsed.approvalId, "failed", {
                      reason: "type_failed_after_dispatch",
                    });
                  }
                }
                throw typeErr;
              }

              otp.commit?.();
              if (approvalConsumed && this.journal !== undefined && parsed.approvalId !== undefined) {
                this.journal.markSettled(parsed.approvalId, "succeeded", {
                  ...(ownerApprovedSelection !== undefined
                    ? { ownerSelectedMessageId: ownerApprovedSelection.messageId }
                    : {}),
                  recipientFrameOrigin: recipient.recipientFrameOrigin,
                });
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
                length: otp.code.length,
                submitted,
              };
            },
            );
          } finally {
            unpinOtpCeremony();
          }
          break;
        }

        case "vault.pay": {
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

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            frameId: parsed.frameId,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });

          // Pin the original live frameId BEFORE checking approval & filling any field!
          const { liveFrame: pinnedInitialFrame } = await this.resolveLiveRecipientFrame(
            handle,
            recipient,
          );
          this.assertNotFenced(callSignal);

          // Validate EVERY field and submit target (including opaque refs!) against the pinned recipient.
          const panTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "panTarget",
            normalizeTarget(parsed.fields.panTarget),
            recipient,
          );
          const cvvTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "cvvTarget",
            normalizeTarget(parsed.fields.cvvTarget),
            recipient,
          );
          const expMonthTarget =
            parsed.fields.expMonthTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "expMonthTarget",
                  normalizeTarget(parsed.fields.expMonthTarget),
                  recipient,
                )
              : undefined;
          const expYearTarget =
            parsed.fields.expYearTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "expYearTarget",
                  normalizeTarget(parsed.fields.expYearTarget),
                  recipient,
                )
              : undefined;
          const holderTarget =
            parsed.fields.holderTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "holderTarget",
                  normalizeTarget(parsed.fields.holderTarget),
                  recipient,
                )
              : undefined;
          const submitTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "submitTarget",
            normalizeTarget(parsed.fields.submitTarget),
            recipient,
          );
          this.assertNotFenced(callSignal);

          const approvalBinding = {
            principal: this.principal,
            accountId: currentAccountId,
            contextId: handle.contextId,
            pageId: handle.pageId,
            docGen: handle.docGen,
            topOrigin: pageInfo.origin,
            recipientFrameOrigin: recipient.recipientFrameOrigin,
            ...(pinnedInitialFrame !== null ? { frameId: pinnedInitialFrame.frameId } : {}),
            frameDocGen: recipient.frameDocGen,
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
              await this.resolveLiveRecipientFrame(handle, recipient);
              this.assertNotFenced(callSignal);
              const card = await this.vault.resolveCardSecret(parsed.cardId, parsed.approvalId);
              this.assertNotFenced(callSignal);
              if (card === null) {
                throw new BrokerRefusal(
                  "card_not_available",
                  `Card ${parsed.cardId} is not authorized for approval ${parsed.approvalId}`,
                );
              }
              this.authority.ceremonyGate.registerCardMask({ pan: card.pan, cvv: card.cvv });

              const fillPinned = async (
                target: OpaqueDriverTarget,
                value: string,
                sealed: boolean,
              ): Promise<void> => {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinned = pinTargetToLiveFrame(target, liveFrame, recipient);
                await this.driver.type(pinned, value, sealed, handle);
              };

              await fillPinned(panTarget, card.pan, true);
              await fillPinned(cvvTarget, card.cvv, true);
              if (expMonthTarget !== undefined && card.expMonth !== undefined) {
                await fillPinned(expMonthTarget, card.expMonth, false);
              }
              if (expYearTarget !== undefined && card.expYear !== undefined) {
                await fillPinned(expYearTarget, card.expYear, false);
              }
              if (holderTarget !== undefined && card.holder !== undefined) {
                await fillPinned(holderTarget, card.holder, false);
              }

              const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
              this.assertNotFenced(callSignal);
              const pinnedSubmit = pinTargetToLiveFrame(submitTarget, submitFrame, recipient);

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
                recipientFrameOrigin: recipient.recipientFrameOrigin,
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
                recipientFrameOrigin: recipient.recipientFrameOrigin,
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

        case "vault.capture": {
          const parsed = vaultCaptureSchema.parse(rawParams);
          if (parsed.provider !== undefined) {
            assertVaultProviderId(parsed.provider);
          }
          if (this.vault.capture === undefined) {
            throw new BrokerRefusal(
              "vault_capture_not_configured",
              "Vault capture is not configured on this broker",
            );
          }
          result = await this.vault.capture({
            name: parsed.name,
            origin: parsed.origin,
            kind: parsed.kind,
            ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
            ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
            ...(parsed.account !== undefined ? { account: parsed.account } : {}),
            signal: callSignal,
          });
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
          const { handle, pageInfo } = await this.resolveAndBindPage(parsed);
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
          if (parsed.kind === "otp" && parsed.topOrigin !== pageInfo.origin) {
            throw new BrokerRefusal(
              "binding_mismatch",
              "OTP approval topOrigin does not match live page origin",
            );
          }

          let otpGrantChallengeStart: number | undefined;
          let otpGrantRecipientFieldKey: string | undefined;
          let otpGrantFrameId: string | undefined;
          let otpGrantFrameDocGen: DocumentGeneration | undefined;
          let otpGrantTopOrigin = parsed.topOrigin;
          if (parsed.kind === "otp") {
            const grantRecipient = this.buildRecipientSpec({
              topOrigin: pageInfo.origin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              frameId: parsed.frameId,
              framePath:
                typeof parsed.detail?.framePath === "string"
                  ? parsed.detail.framePath
                  : undefined,
              frameDocGen: parsed.frameDocGen,
              pageDocGen: handle.docGen,
            });
            const { livePage: grantLivePage, liveFrame: grantLiveFrame } =
              await this.resolveLiveRecipientFrame(handle, grantRecipient);
            this.assertNotFenced(callSignal);
            otpGrantTopOrigin = grantLivePage.origin;
            if (grantLiveFrame !== null) {
              otpGrantFrameId = grantLiveFrame.frameId;
            }
            otpGrantFrameDocGen = grantRecipient.frameDocGen;

            const rawTarget = parsed.detail?.target;
            if (rawTarget === undefined) {
              throw new BrokerRefusal(
                "invalid_arguments",
                "OTP approval requires detail.target identifying the recipient input field",
              );
            }
            const parsedTarget = opaqueDriverTargetSchema.parse(rawTarget);
            const unwrappedTarget = await validateAndUnwrapTarget(
              this.driver,
              handle,
              "target",
              normalizeTarget(parsedTarget),
              grantRecipient,
            );
            this.assertNotFenced(callSignal);
            const pinnedGrantTarget = pinTargetToLiveFrame(
              unwrappedTarget,
              grantLiveFrame,
              grantRecipient,
            );
            otpGrantRecipientFieldKey = canonicalizeOtpRecipientTarget(pinnedGrantTarget);

            const rawChallengeStart = parsed.detail?.challengeStart;
            if (rawChallengeStart !== undefined) {
              if (
                typeof rawChallengeStart !== "number" ||
                !Number.isInteger(rawChallengeStart) ||
                rawChallengeStart < 0
              ) {
                throw new BrokerRefusal(
                  "invalid_arguments",
                  "OTP approval detail.challengeStart must be a non-negative integer timestamp",
                );
              }
              otpGrantChallengeStart = rawChallengeStart;
            } else {
              const activeLogin = this.lastLoginChallengeByPage.get(handle.pageId);
              if (activeLogin !== undefined && activeLogin.origin === grantLivePage.origin) {
                otpGrantChallengeStart = activeLogin.startedAtMs;
              } else {
                throw new BrokerRefusal(
                  "invalid_arguments",
                  "OTP approval requires detail.challengeStart (or an active same-origin vault.login)",
                );
              }
            }
          }

          const requestedApprovalId = parsed.approvalId ?? `appr_${randomUUID()}`;
          receiptApprovalId = requestedApprovalId;
          // Pin BEFORE `requestApproval` starts so a slow first approval call
          // cannot be reaped mid-flight by an ephemeral idle TTL.
          const unpinInFlightGrant = this.pinAll("ceremony", handle.contextId, `grant:${callId}`);
          try {
            const grantTopOrigin = parsed.kind === "otp" ? otpGrantTopOrigin : parsed.topOrigin;
            const effectiveFrameId = parsed.kind === "otp" ? otpGrantFrameId : parsed.frameId;
            const effectiveFrameDocGen =
              parsed.kind === "otp"
                ? otpGrantFrameDocGen
                : parsed.frameDocGen !== undefined
                  ? asDocumentGeneration(parsed.frameDocGen)
                  : undefined;
            const decision = await this.vault.requestApproval({
              approvalId: requestedApprovalId,
              explicitApprovalId: parsed.approvalId !== undefined,
              kind: parsed.kind,
              ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
              ...(parsed.account !== undefined ? { account: parsed.account } : {}),
              principal: { ...this.principal },
              accountId: this.currentAccountId(),
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              topOrigin: grantTopOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              ...(effectiveFrameId !== undefined ? { frameId: effectiveFrameId } : {}),
              ...(effectiveFrameDocGen !== undefined ? { frameDocGen: effectiveFrameDocGen } : {}),
              ...(otpGrantChallengeStart !== undefined
                ? { challengeStart: otpGrantChallengeStart }
                : {}),
              ...(otpGrantRecipientFieldKey !== undefined
                ? { recipientFieldKey: otpGrantRecipientFieldKey }
                : {}),
              ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
              signal: callSignal,
            });
            this.assertNotFenced(callSignal);
            if (!decision.approved) {
              if (decision.pending === true) {
                const pendingId = decision.approvalId ?? requestedApprovalId;
                receiptApprovalId = pendingId;
                // Transfer custody from the in-flight pin to the bounded pending
                // approval pin BEFORE `finally` releases `unpinInFlightGrant`.
                this.holdPendingApprovalPin(pendingId, handle.contextId);
                const pendingResult = {
                  approved: false,
                  status: "approval_pending",
                  approvalId: pendingId,
                  ...(decision.approvalUrl !== undefined
                    ? { approvalUrl: decision.approvalUrl }
                    : {}),
                  ...(decision.message !== undefined ? { message: decision.message } : {}),
                };
                const scrubbedPending = this.authority.ceremonyGate.scrubValue(pendingResult);
                const receipt = recordReceipt("ok", {
                  code: "approval_pending",
                  ...(decision.message !== undefined ? { message: decision.message } : {}),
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
            // Strip untrusted caller-supplied broker binding keys so ONLY the
            // broker authority can populate them in CeremonyJournal.
            let sanitizedCallerDetail: Record<string, unknown> | undefined;
            if (parsed.detail !== undefined) {
              const copy: Record<string, unknown> = { ...parsed.detail };
              delete copy.ownerSelectedMessageId;
              delete copy.boundChallengeStart;
              delete copy.boundRecipientFieldKey;
              sanitizedCallerDetail = copy;
            }
            const brokerSelectedMessageId = decision.selectedMessageId?.trim();
            if (
              parsed.kind === "otp" &&
              (brokerSelectedMessageId === undefined || brokerSelectedMessageId.length === 0)
            ) {
              throw new BrokerRefusal(
                "approval_denied",
                "Broker OTP approval decision must specify an owner-selected messageId",
              );
            }
            const detailWithTerms =
              decision.checkoutTerms !== undefined ||
              (brokerSelectedMessageId !== undefined && brokerSelectedMessageId.length > 0) ||
              otpGrantChallengeStart !== undefined ||
              otpGrantRecipientFieldKey !== undefined
                ? {
                    ...(sanitizedCallerDetail ?? {}),
                    ...(decision.checkoutTerms !== undefined
                      ? { signedCheckoutTerms: decision.checkoutTerms }
                      : {}),
                    ...(brokerSelectedMessageId !== undefined && brokerSelectedMessageId.length > 0
                      ? { ownerSelectedMessageId: brokerSelectedMessageId }
                      : {}),
                    ...(otpGrantChallengeStart !== undefined
                      ? { boundChallengeStart: otpGrantChallengeStart }
                      : {}),
                    ...(otpGrantRecipientFieldKey !== undefined
                      ? { boundRecipientFieldKey: otpGrantRecipientFieldKey }
                      : {}),
                  }
                : sanitizedCallerDetail;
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
                topOrigin: grantTopOrigin,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
                ...(effectiveFrameId !== undefined ? { frameId: effectiveFrameId } : {}),
                ...(effectiveFrameDocGen !== undefined
                  ? { frameDocGen: effectiveFrameDocGen }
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
            receiptApprovalId = revealed.approvalId;
            const pendingResult = {
              status: "approval_pending" as const,
              approvalId: revealed.approvalId,
              approvalUrl: revealed.approvalUrl,
            };
            const receipt = recordReceipt("ok", {
              code: "approval_pending",
              message: `Passkey approval required (${revealed.approvalId}): ${revealed.approvalUrl}`,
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
      return { ok: true, result: scrubbedResult, receipt };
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
        if (error.code === "outcome_unknown") {
          receiptReconciliationRequired = true;
        }
        const scrubbedMessage = this.authority.ceremonyGate.scrubValue(error.message);
        const otpCandidates =
          error instanceof MacOsMessagesOtpError && error.candidates !== undefined
            ? error.candidates
            : undefined;
        const receipt = recordReceipt(status, {
          code: error.code,
          message: scrubbedMessage,
          ...(status === "needs_owner_action" ? { reason: error.code } : {}),
          ...(otpCandidates !== undefined ? { otpCandidates } : {}),
        });
        return { ok: false, error: { code: error.code, message: scrubbedMessage }, receipt };
      }
      const message = this.authority.ceremonyGate.scrubValue(
        error instanceof Error ? error.message : String(error),
      );
      const receipt = recordReceipt("refused", { code: "broker_execution_failed", message });
      return { ok: false, error: { code: "broker_execution_failed", message }, receipt };
    } finally {
      composedSignal.dispose();
    }
  }
}
