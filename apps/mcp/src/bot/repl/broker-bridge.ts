import { randomUUID } from "node:crypto";
import { z } from "zod";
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
import type { BrokerCallReceipt, BrokerRpcMethod } from "../broker/protocol.js";
import {
  assertFrameTargetBinding,
  assertSameOriginEvaluate,
  type FrameBindingActual,
} from "../broker/ceremony-gate.js";
import type { CeremonyJournal, CeremonyKind } from "../broker/ceremony-journal.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { containsForbiddenCardToken, opaqueDriverTargetSchema } from "./protocol.js";

export type { ReplDriverBackend };

export interface VaultEntrySummary {
  readonly id: string;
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

export interface VaultApprovalRequest {
  readonly approvalId: string;
  readonly kind: CeremonyKind;
  readonly principal: BrokerPrincipal;
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen: DocumentGeneration;
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly frameDocGen?: DocumentGeneration;
  readonly detail?: Record<string, unknown>;
}

export interface VaultApprovalDecision {
  readonly approved: boolean;
  readonly code?: string;
  readonly message?: string;
}

/**
 * Broker-side vault provider. Secret resolution and approval authorization run
 * ONLY inside the privileged broker process and never cross the REPL IPC bridge.
 */
export interface ReplVaultProvider {
  list(filter?: { service?: string; origin?: string }): Promise<VaultEntrySummary[]>;
  cards(): Promise<VaultCardSummary[]>;
  resolveLoginSecret(credentialId: string, topOrigin: string): Promise<VaultLoginSecret | null>;
  resolveOtpSecret(
    sourceId: string | undefined,
    topOrigin: string,
  ): Promise<{ code: string } | null>;
  resolveCardSecret(cardId: string, approvalId: string): Promise<VaultCardSecret | null>;
  /**
   * Privileged broker/human approval authority. Untrusted REPL `vault.grant()`
   * calls MUST pass through this authority; if omitted or denied, `vault.grant`
   * fails closed and records no approval.
   */
  requestApproval?(request: VaultApprovalRequest): Promise<VaultApprovalDecision>;
  capture?(params: {
    name: string;
    origin: string;
    kind: "login" | "api_key" | "note";
    fields?: Record<string, string>;
  }): Promise<{ entryId: string; stored: true }>;
  fetch?(params: {
    credentialId: string;
    url: string;
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; body: string }>;
  reveal?(params: {
    credentialId: string;
    approvalId?: string;
    reason: string;
  }): Promise<{ allowed: boolean; value?: string; code?: string; message?: string }>;
}

export interface ReplBrokerBridgeOptions {
  authority: BrokerAuthority;
  sessionId: string;
  principal: BrokerPrincipal;
  driver: ReplDriverBackend;
  vault: ReplVaultProvider;
  journal?: CeremonyJournal;
}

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
const observeSchema = z.object({ ...pageScopedBase, settlePage: z.boolean().optional() }).strict();
const framesSchema = z.object({ ...pageScopedBase }).strict();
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

const vaultListSchema = z
  .object({
    service: z.string().min(1).optional(),
    origin: z.string().min(1).optional(),
  })
  .strict();

const vaultLoginSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    credentialId: z.string().min(1),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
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
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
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
    framePath: z.string().min(1),
    frameDocGen: z.number().int().nonnegative(),
    amountCents: z.number().int().nonnegative().optional(),
    currency: z.string().min(3).max(8).optional(),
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
  })
  .strict();

const vaultFetchSchema = z
  .object({
    credentialId: z.string().min(1),
    url: z.string().url(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),
  })
  .strict();

const vaultGrantSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    approvalId: z.string().min(1).optional(),
    kind: z.enum(["payment", "login", "otp", "submit"]),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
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
    credentialId: z.string().min(1),
    approvalId: z.string().min(1).optional(),
    reason: z.string().min(1),
  })
  .strict();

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
}

/**
 * Validate that a field/submit target supplied to `vault.login`, `vault.otp`,
 * or `vault.pay` matches the exact pinned recipient frame, origin, and
 * generation before any write is allowed to start.
 */
function assertTargetMatchesRecipient(
  label: string,
  target: OpaqueDriverTarget,
  recipient: PinnedRecipientSpec,
): void {
  if (recipient.isMainFrame) {
    if (target.kind === "selector") return;
    if (target.kind === "ref" && target.frame === undefined) return;
    const frame = target.kind === "frame" ? target.frame : target.frame;
    if (
      frame === undefined ||
      frame.framePath !== "main" ||
      frame.frameOrigin !== recipient.recipientFrameOrigin ||
      (frame.frameDocGen !== undefined && frame.frameDocGen !== recipient.frameDocGen)
    ) {
      throw new BrokerRefusal(
        "target_binding_mismatch",
        `Field target ${label} does not match pinned main-frame recipient (${recipient.recipientFrameOrigin})`,
      );
    }
    return;
  }

  // Child-frame recipient: EVERY field/submit target MUST explicitly target
  // that exact child frame (same framePath, frameOrigin, URL origin, and frameDocGen).
  const frame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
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
}

/**
 * Construct a driver target strictly pinned to the verified live frame's
 * `(frameId, framePath, frameOrigin, frameUrl, frameDocGen)` right before dispatch.
 */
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

/**
 * Privileged broker-side RPC dispatcher for an unprivileged REPL worker.
 *
 * Enforces:
 * - Versioned, schema-validated `browser.*`, `page.*`, and `vault.*` RPCs
 * - Live `(principal, contextId, pageId, docGen)` revalidation at dispatch AND delivery
 * - Exclusive ceremony leases with production-side event suppression & buffer drainage
 * - Exact per-field target pinning (`pageId`, `docGen`, `framePath`, `frameOrigin`, `frameDocGen`)
 * - Unconditional cross-origin `frame.evaluate` refusal
 * - No per-digit `{{pan:N}}` tokens in `page.type` or `vault.pay`
 * - Durable SQLite WAL approval verification BEFORE fill + intent commit BEFORE submit
 * - Trusted broker approval authority (`vault.grant` never self-authorizes) & principal-checked `vault.revoke`
 * - Disconnect/close fencing preserving `outcome_unknown` receipts without late overwrites
 * - Scrubbing of results, error messages, AND receipts via `CeremonyGate`
 */
export class ReplBrokerBridge {
  private readonly authority: BrokerAuthority;
  private readonly sessionId: string;
  private readonly principal: BrokerPrincipal;
  private readonly driver: ReplDriverBackend;
  private readonly vault: ReplVaultProvider;
  private readonly journal?: CeremonyJournal;
  private readonly inFlightApprovals = new Set<string>();
  private readonly disconnectedApprovals = new Set<string>();
  private readonly receipts: BrokerCallReceipt[] = [];
  private bridgeAbort = new AbortController();
  private closed = false;

  constructor(options: ReplBrokerBridgeOptions) {
    this.authority = options.authority;
    this.sessionId = options.sessionId;
    this.principal = { ...options.principal };
    this.driver = options.driver;
    this.vault = options.vault;
    const journal = options.journal ?? options.authority.ceremonyJournal;
    if (journal !== undefined) {
      this.journal = journal;
    }
  }

  allReceipts(): readonly BrokerCallReceipt[] {
    return this.receipts;
  }

  /**
   * Called by `ReplWorkerHost` or `OperatorBroker` when the child worker or
   * client connection crashes/disconnects. Fences any in-flight ceremony work
   * and marks in-flight journaled approvals as `outcome_unknown` in WAL.
   */
  onWorkerDisconnect(reason = "worker_disconnected_post_submit"): void {
    const abortReason = new BrokerRefusal("worker_disconnected", reason);
    if (!this.bridgeAbort.signal.aborted) {
      this.bridgeAbort.abort(abortReason);
    }
    for (const approvalId of this.inFlightApprovals) {
      this.disconnectedApprovals.add(approvalId);
      this.journal?.markWorkerDisconnected(approvalId, reason);
    }
    this.journal?.markPrincipalInFlightUnknown(this.principal.clientId, reason);
    // Reset abort controller for a cleanly respawned worker (unless permanently closed).
    if (!this.closed) {
      this.bridgeAbort = new AbortController();
    }
  }

  /** Permanently close this bridge (session closed or broker shutting down). */
  close(reason = "session_closed"): void {
    this.closed = true;
    this.onWorkerDisconnect(reason);
  }

  private assertNotFenced(signal?: AbortSignal): void {
    if (this.closed) {
      throw new BrokerRefusal("stale_lease", "REPL session bridge is closed");
    }
    if (signal?.aborted) {
      const reason = signal.reason;
      if (reason instanceof BrokerRefusal) throw reason;
      throw new BrokerRefusal("cancelled", "Operation fenced by disconnect or close");
    }
  }

  private async resolveAndBindPage(scoped: {
    contextId?: string | undefined;
    pageId?: string | undefined;
    docGen?: number | undefined;
  }): Promise<{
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

    return { pageInfo: liveInfo, handle: liveInfo.handle };
  }

  /**
   * Re-read the LIVE page from the driver before delivering a result back to
   * the untrusted REPL worker so mid-call navigation, origin change, or close
   * never slips past a cached binding table.
   */
  private async revalidateLiveDelivery(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    expectedOrigin?: string,
  ): Promise<OpaquePageInfo> {
    this.authority.ceremonyGate.assertNoConflictingCeremony(this.principal, this.sessionId);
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
    const livePage = await this.revalidateLiveDelivery(handle, recipient.topOrigin);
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

    const info = await this.driver.resolveFrameInfo(livePage.handle, {
      framePath: recipient.framePath,
    });
    const actual: FrameBindingActual | null =
      info === null
        ? null
        : {
            topOrigin: livePage.origin,
            frameOrigin: info.frameOrigin,
            framePath: info.framePath,
            frameDocGen: info.frameDocGen,
          };
    assertFrameTargetBinding(
      {
        topOrigin: recipient.topOrigin,
        recipientFrameOrigin: recipient.recipientFrameOrigin,
        framePath: recipient.framePath,
        frameDocGen: recipient.frameDocGen,
      },
      actual,
    );
    return { livePage, liveFrame: info };
  }

  private buildRecipientSpec(params: {
    topOrigin: string;
    recipientFrameOrigin?: string | undefined;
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
    };
  }

  async dispatch(
    callId: string,
    method: BrokerRpcMethod,
    rawParams: Record<string, unknown>,
  ): Promise<RpcDispatchResult> {
    const startedAt = Date.now();
    const callSignal = this.bridgeAbort.signal;
    let receiptContextId: OpaqueContextId | undefined;
    let receiptPageId: OpaquePageId | undefined;
    let receiptDocGen: DocumentGeneration | undefined;
    let receiptApprovalId: string | undefined;
    let receiptSubmitIntentId: string | undefined;
    let receiptDispatchCount: number | undefined;
    let receiptReconciliationRequired: boolean | undefined;

    const recordReceipt = (
      status: BrokerCallReceipt["status"],
      extra?: { code?: string; message?: string },
    ): BrokerCallReceipt => {
      const scrubbedCode =
        extra?.code !== undefined ? this.authority.ceremonyGate.scrubValue(extra.code) : undefined;
      const scrubbedMessage =
        extra?.message !== undefined
          ? this.authority.ceremonyGate.scrubValue(extra.message)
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
      };
      this.receipts.push(receipt);
      return receipt;
    };

    try {
      this.assertNotFenced(callSignal);
      this.authority.ceremonyGate.assertNoConflictingCeremony(this.principal, this.sessionId);

      let result: unknown;

      switch (method) {
        case "browser.pages": {
          const pages = await this.driver.listPages();
          result = pages.map((p) => ({
            contextId: p.handle.contextId,
            pageId: p.handle.pageId,
            docGen: p.handle.docGen,
            url: p.url,
            origin: p.origin,
          }));
          break;
        }

        case "browser.currentPage": {
          const current = await this.driver.currentPage();
          this.authority.bindSessionHandle(this.principal, this.sessionId, {
            contextId: current.handle.contextId,
            pageId: current.handle.pageId,
            docGen: current.handle.docGen,
            topOrigin: current.origin,
          });
          receiptContextId = current.handle.contextId;
          receiptPageId = current.handle.pageId;
          receiptDocGen = current.handle.docGen;
          result = {
            contextId: current.handle.contextId,
            pageId: current.handle.pageId,
            docGen: current.handle.docGen,
            url: current.url,
            origin: current.origin,
          };
          break;
        }

        case "browser.newPage": {
          const parsed = z
            .object({ url: z.string().min(1).optional() })
            .strict()
            .parse(rawParams);
          const created = await this.driver.newPage(
            parsed.url !== undefined ? { url: parsed.url } : undefined,
          );
          this.authority.bindSessionHandle(this.principal, this.sessionId, {
            contextId: created.handle.contextId,
            pageId: created.handle.pageId,
            docGen: created.handle.docGen,
            topOrigin: created.origin,
          });
          receiptContextId = created.handle.contextId;
          receiptPageId = created.handle.pageId;
          receiptDocGen = created.handle.docGen;
          result = {
            contextId: created.handle.contextId,
            pageId: created.handle.pageId,
            docGen: created.handle.docGen,
            url: created.url,
            origin: created.origin,
          };
          break;
        }

        case "browser.closePage": {
          const parsed = z
            .object({ pageId: z.string().min(1) })
            .strict()
            .parse(rawParams);
          const { handle } = await this.resolveAndBindPage({ pageId: parsed.pageId });
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          await this.driver.closePage(handle);
          result = { closed: true, pageId: handle.pageId };
          break;
        }

        case "page.navigate": {
          const parsed = navigateSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          await this.driver.navigate(parsed.url, handle);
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
            result = {
              contextId: updated.handle.contextId,
              pageId: updated.handle.pageId,
              docGen: updated.handle.docGen,
              url: updated.url,
              origin: updated.origin,
            };
          } else {
            receiptDocGen = handle.docGen;
            result = { navigated: true };
          }
          break;
        }

        case "page.click": {
          const parsed = clickSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const target = normalizeTarget(parsed.target);
          await this.driver.click({ ...target, method: parsed.method as ClickMethod }, handle);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = { clicked: true };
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
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const target = normalizeTarget(parsed.target);
          await this.driver.type(target, parsed.text, parsed.sealed, handle);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = { typed: true };
          break;
        }

        case "page.select": {
          const parsed = selectSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const selected = await this.driver.select(
            normalizeTarget(parsed.target),
            parsed.optionMatcher,
            handle,
          );
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = { selected: this.authority.ceremonyGate.scrubValue(selected) };
          break;
        }

        case "page.press": {
          const parsed = pressSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          await this.driver.press(parsed.key, handle);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = { pressed: parsed.key };
          break;
        }

        case "page.scroll": {
          const parsed = scrollSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          await this.driver.scroll(
            parsed.direction,
            handle,
            parsed.target !== undefined ? normalizeTarget(parsed.target) : undefined,
          );
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = { scrolled: parsed.direction };
          break;
        }

        case "page.screenshot": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal("ceremony_active", "Screenshots are silenced during ceremony");
          }
          const parsed = screenshotSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const image = await this.driver.screenshot(handle);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = { image: this.authority.ceremonyGate.scrubValue(image) };
          break;
        }

        case "page.observe": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal("ceremony_active", "Observations are silenced during ceremony");
          }
          const parsed = observeSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const capture = await this.driver.observe(handle, parsed.settlePage);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = this.authority.ceremonyGate.scrubValue(capture);
          break;
        }

        case "page.frames": {
          const parsed = framesSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const frames = await this.driver.listFrames(handle);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = frames;
          break;
        }

        case "page.evaluate": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal("ceremony_active", "Evaluation is blocked during ceremony");
          }
          const parsed = evaluateSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const evalResult = await this.driver.evaluate(handle, parsed.expression);
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = this.authority.ceremonyGate.scrubValue(evalResult);
          break;
        }

        case "page.frame.evaluate": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal(
              "ceremony_active",
              "Frame evaluation is blocked during ceremony",
            );
          }
          const parsed = frameEvaluateSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const frameInfo = await this.driver.resolveFrameInfo(handle, {
            ...(parsed.frame.frameId !== undefined ? { frameId: parsed.frame.frameId } : {}),
            ...(parsed.frame.framePath !== undefined ? { framePath: parsed.frame.framePath } : {}),
          });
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
          const evalResult = await this.driver.evaluateInFrame(
            handle,
            frameInfo,
            parsed.expression,
          );
          await this.revalidateLiveDelivery(handle, pageInfo.origin);
          result = this.authority.ceremonyGate.scrubValue(evalResult);
          break;
        }

        case "vault.list": {
          const parsed = vaultListSchema.parse(rawParams);
          result = await this.vault.list({
            ...(parsed.service !== undefined ? { service: parsed.service } : {}),
            ...(parsed.origin !== undefined ? { origin: parsed.origin } : {}),
          });
          break;
        }

        case "vault.cards": {
          result = await this.vault.cards();
          break;
        }

        case "vault.login": {
          const parsed = vaultLoginSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          if (parsed.approvalId !== undefined) receiptApprovalId = parsed.approvalId;
          if (parsed.submitIntentId !== undefined) receiptSubmitIntentId = parsed.submitIntentId;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });

          const usernameTarget =
            parsed.fields.usernameTarget !== undefined
              ? normalizeTarget(parsed.fields.usernameTarget)
              : undefined;
          const passwordTarget = normalizeTarget(parsed.fields.passwordTarget);
          const submitTarget =
            parsed.fields.submitTarget !== undefined
              ? normalizeTarget(parsed.fields.submitTarget)
              : undefined;

          // Validate EVERY field/submit target matches the pinned recipient BEFORE filling anything.
          if (usernameTarget !== undefined) {
            assertTargetMatchesRecipient("usernameTarget", usernameTarget, recipient);
          }
          assertTargetMatchesRecipient("passwordTarget", passwordTarget, recipient);
          if (submitTarget !== undefined) {
            assertTargetMatchesRecipient("submitTarget", submitTarget, recipient);
          }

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
              const secret = await this.vault.resolveLoginSecret(
                parsed.credentialId,
                parsed.topOrigin,
              );
              if (secret === null) {
                throw new BrokerRefusal(
                  "credential_not_found",
                  `Credential ${parsed.credentialId} not available for origin ${parsed.topOrigin}`,
                );
              }
              this.authority.ceremonyGate.registerSecretMarker(secret.password);

              // If an approvalId is supplied, verify it BEFORE filling any field.
              if (this.journal !== undefined && parsed.approvalId !== undefined) {
                const verified = this.journal.verifyPendingApproval({
                  approvalId: parsed.approvalId,
                  kind: "login",
                  ...(parsed.submitIntentId !== undefined
                    ? { submitIntentId: parsed.submitIntentId }
                    : {}),
                  binding: {
                    principal: this.principal,
                    contextId: handle.contextId,
                    pageId: handle.pageId,
                    docGen: handle.docGen,
                    topOrigin: pageInfo.origin,
                    recipientFrameOrigin: recipient.recipientFrameOrigin,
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
                this.assertNotFenced(callSignal);
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                const pinnedUsername = pinTargetToLiveFrame(usernameTarget, liveFrame, recipient);
                await this.driver.type(pinnedUsername, secret.username, false, handle);
                fieldsFilled += 1;
              }

              this.assertNotFenced(callSignal);
              {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                const pinnedPassword = pinTargetToLiveFrame(passwordTarget, liveFrame, recipient);
                await this.driver.type(pinnedPassword, secret.password, true, handle);
                fieldsFilled += 1;
              }

              let submitted = false;
              if (submitTarget !== undefined) {
                this.assertNotFenced(callSignal);
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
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
                      contextId: handle.contextId,
                      pageId: handle.pageId,
                      docGen: handle.docGen,
                      topOrigin: pageInfo.origin,
                      recipientFrameOrigin: recipient.recipientFrameOrigin,
                      frameDocGen: recipient.frameDocGen,
                    },
                  });
                  if (!consumed.ok) {
                    receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                    receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                    throw new BrokerRefusal(consumed.reason, consumed.message);
                  }
                  receiptDispatchCount = consumed.record.dispatchCount;
                  this.inFlightApprovals.add(parsed.approvalId);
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
          break;
        }

        case "vault.otp": {
          const parsed = vaultOtpSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });
          const otpTarget = normalizeTarget(parsed.target);
          const submitTarget =
            parsed.submitTarget !== undefined ? normalizeTarget(parsed.submitTarget) : undefined;
          assertTargetMatchesRecipient("target", otpTarget, recipient);
          if (submitTarget !== undefined) {
            assertTargetMatchesRecipient("submitTarget", submitTarget, recipient);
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
              const otp = await this.vault.resolveOtpSecret(parsed.sourceId, parsed.topOrigin);
              if (otp === null) {
                throw new BrokerRefusal("otp_unavailable", "No OTP code available for origin");
              }
              this.authority.ceremonyGate.registerSecretMarker(otp.code);

              const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
              const pinnedOtpTarget = pinTargetToLiveFrame(otpTarget, liveFrame, recipient);
              await this.driver.type(pinnedOtpTarget, otp.code, true, handle);

              let submitted = false;
              if (submitTarget !== undefined) {
                this.assertNotFenced(callSignal);
                const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                  handle,
                  recipient,
                );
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

          // Durable SQLite WAL journal is mandatory for vault.pay.
          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.pay",
            );
          }

          // Check durable WAL journal BEFORE touching the browser or filling any field!
          const existingByIntent = this.journal.getBySubmitIntent(parsed.submitIntentId);
          const existingByApproval = this.journal.getApproval(parsed.approvalId);
          const existing = existingByIntent ?? existingByApproval;
          if (existing !== null && existing.status !== "pending") {
            receiptDispatchCount = existing.dispatchCount;
            receiptReconciliationRequired = existing.status === "outcome_unknown";
            const status = existing.status === "outcome_unknown" ? "outcome_unknown" : "refused";
            const code =
              existing.status === "outcome_unknown"
                ? "outcome_unknown"
                : "duplicate_submit_blocked";
            const message =
              existing.status === "outcome_unknown"
                ? `Payment ${parsed.approvalId} has outcome_unknown (dispatchCount=${existing.dispatchCount}); reconcile before retrying`
                : `Payment ${parsed.approvalId} already finalized/dispatched (${existing.status}, dispatchCount=${existing.dispatchCount})`;
            const receipt = recordReceipt(status, { code, message });
            return {
              ok: false,
              error: { code, message },
              receipt,
            };
          }

          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });

          // Validate EVERY field and submit target matches the pinned recipient BEFORE filling.
          const panTarget = normalizeTarget(parsed.fields.panTarget);
          const cvvTarget = normalizeTarget(parsed.fields.cvvTarget);
          const expMonthTarget =
            parsed.fields.expMonthTarget !== undefined
              ? normalizeTarget(parsed.fields.expMonthTarget)
              : undefined;
          const expYearTarget =
            parsed.fields.expYearTarget !== undefined
              ? normalizeTarget(parsed.fields.expYearTarget)
              : undefined;
          const holderTarget =
            parsed.fields.holderTarget !== undefined
              ? normalizeTarget(parsed.fields.holderTarget)
              : undefined;
          const submitTarget = normalizeTarget(parsed.fields.submitTarget);

          assertTargetMatchesRecipient("panTarget", panTarget, recipient);
          assertTargetMatchesRecipient("cvvTarget", cvvTarget, recipient);
          if (expMonthTarget !== undefined) {
            assertTargetMatchesRecipient("expMonthTarget", expMonthTarget, recipient);
          }
          if (expYearTarget !== undefined) {
            assertTargetMatchesRecipient("expYearTarget", expYearTarget, recipient);
          }
          if (holderTarget !== undefined) {
            assertTargetMatchesRecipient("holderTarget", holderTarget, recipient);
          }
          assertTargetMatchesRecipient("submitTarget", submitTarget, recipient);

          const approvalBinding = {
            principal: this.principal,
            contextId: handle.contextId,
            pageId: handle.pageId,
            docGen: handle.docGen,
            topOrigin: pageInfo.origin,
            recipientFrameOrigin: recipient.recipientFrameOrigin,
            frameDocGen: recipient.frameDocGen,
          };

          // Require a valid trusted pending approval bound to this exact
          // (principal, kind="payment", page, docGen, origin, frameDocGen)
          // BEFORE filling ANY card field!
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
              const card = await this.vault.resolveCardSecret(parsed.cardId, parsed.approvalId);
              if (card === null) {
                throw new BrokerRefusal(
                  "card_not_available",
                  `Card ${parsed.cardId} is not authorized for approval ${parsed.approvalId}`,
                );
              }
              // Install session-persistent output mask BEFORE any keystroke touches the page.
              this.authority.ceremonyGate.registerCardMask({ pan: card.pan, cvv: card.cvv });

              const fillPinned = async (
                target: OpaqueDriverTarget,
                value: string,
                sealed: boolean,
              ): Promise<void> => {
                this.assertNotFenced(callSignal);
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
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

              // Final live-frame verification before write-ahead commit + submit dispatch.
              this.assertNotFenced(callSignal);
              const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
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
                receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                throw new BrokerRefusal(consumed.reason, consumed.message);
              }
              receiptDispatchCount = consumed.record.dispatchCount;
              this.inFlightApprovals.add(parsed.approvalId);

              try {
                if (this.driver.submitPayment !== undefined) {
                  await this.driver.submitPayment(handle, pinnedSubmit, {
                    approvalId: parsed.approvalId,
                    submitIntentId: parsed.submitIntentId,
                  });
                } else {
                  await this.driver.click({ ...pinnedSubmit, method: "click" }, handle);
                }
              } catch (submitError) {
                this.inFlightApprovals.delete(parsed.approvalId);
                this.journal!.markWorkerDisconnected(
                  parsed.approvalId,
                  submitError instanceof Error ? submitError.message : "submit_interrupted",
                );
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Payment submit interrupted after WAL commit for ${parsed.approvalId}`,
                );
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
              // Preserve outcome_unknown if a concurrent disconnect beat settlement.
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
          break;
        }

        case "vault.capture": {
          const parsed = vaultCaptureSchema.parse(rawParams);
          if (this.vault.capture === undefined) {
            result = {
              entryId: `cap_${randomUUID()}`,
              stored: true,
              name: parsed.name,
              origin: parsed.origin,
              kind: parsed.kind,
            };
          } else {
            result = await this.vault.capture({
              name: parsed.name,
              origin: parsed.origin,
              kind: parsed.kind,
              ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
            });
          }
          break;
        }

        case "vault.fetch": {
          const parsed = vaultFetchSchema.parse(rawParams);
          if (this.vault.fetch === undefined) {
            throw new BrokerRefusal(
              "vault_fetch_not_configured",
              "Broker vault.fetch provider is not configured in Milestone 0",
            );
          }
          const fetched = await this.vault.fetch({
            credentialId: parsed.credentialId,
            url: parsed.url,
            ...(parsed.method !== undefined ? { method: parsed.method } : {}),
            ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
            ...(parsed.body !== undefined ? { body: parsed.body } : {}),
          });
          result = this.authority.ceremonyGate.scrubValue(fetched);
          break;
        }

        case "vault.grant": {
          const parsed = vaultGrantSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.grant",
            );
          }
          // Untrusted worker input can NEVER self-mint a trusted approval:
          // `vault.grant` must be authorized by the privileged broker approval authority.
          if (this.vault.requestApproval === undefined) {
            throw new BrokerRefusal(
              "approval_denied",
              "Approval requests require a privileged broker approval authority",
            );
          }
          const approvalId = parsed.approvalId ?? `appr_${randomUUID()}`;
          receiptApprovalId = approvalId;
          const decision = await this.vault.requestApproval({
            approvalId,
            kind: parsed.kind,
            principal: { ...this.principal },
            contextId: handle.contextId,
            pageId: handle.pageId,
            docGen: handle.docGen,
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            ...(parsed.frameDocGen !== undefined
              ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
              : {}),
            ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
          });
          if (!decision.approved) {
            throw new BrokerRefusal(
              decision.code ?? "approval_denied",
              decision.message ?? "Approval request denied by broker authority",
            );
          }
          const rec = this.journal.recordApproval({
            approvalId,
            kind: parsed.kind,
            authorizedBy: "broker_authority",
            binding: {
              principal: this.principal,
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              topOrigin: parsed.topOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              ...(parsed.frameDocGen !== undefined
                ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                : {}),
            },
            ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
          });
          result = {
            approvalId: rec.approvalId,
            status: rec.status,
            topOrigin: rec.topOrigin,
            recipientFrameOrigin: rec.recipientFrameOrigin,
          };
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
          result = { revoked: true, approvalId: parsed.approvalId };
          break;
        }

        case "vault.reveal": {
          const parsed = vaultRevealSchema.parse(rawParams);
          if (parsed.approvalId !== undefined) receiptApprovalId = parsed.approvalId;
          if (this.vault.reveal === undefined) {
            throw new BrokerRefusal(
              "reveal_requires_approval",
              "Direct secret reveal is gated and unavailable without explicit human approval",
            );
          }
          const revealed = await this.vault.reveal({
            credentialId: parsed.credentialId,
            reason: parsed.reason,
            ...(parsed.approvalId !== undefined ? { approvalId: parsed.approvalId } : {}),
          });
          if (!revealed.allowed) {
            throw new BrokerRefusal(
              revealed.code ?? "reveal_requires_approval",
              revealed.message ?? "Secret reveal denied",
            );
          }
          result = { revealed: true, value: revealed.value };
          break;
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
              : "refused";
        if (error.code === "outcome_unknown") {
          receiptReconciliationRequired = true;
        }
        const scrubbedMessage = this.authority.ceremonyGate.scrubValue(error.message);
        const receipt = recordReceipt(status, { code: error.code, message: scrubbedMessage });
        return { ok: false, error: { code: error.code, message: scrubbedMessage }, receipt };
      }
      const message = this.authority.ceremonyGate.scrubValue(
        error instanceof Error ? error.message : String(error),
      );
      const receipt = recordReceipt("refused", { code: "broker_execution_failed", message });
      return { ok: false, error: { code: "broker_execution_failed", message }, receipt };
    }
  }
}
