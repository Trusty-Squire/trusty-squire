import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  type BrowserDriver,
  type ClickMethod,
  type DocumentGeneration,
  type FrameTarget,
  type OpaqueContextId,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageId,
  type OpaquePageInfo,
  type PageHandle,
} from "../driver/types.js";
import type { BrokerAuthority, BrokerPrincipal } from "../broker/authority.js";
import type { BrokerCallReceipt, BrokerRpcMethod } from "../broker/protocol.js";
import {
  assertFrameTargetBinding,
  assertSameOriginEvaluate,
  type FrameBindingActual,
} from "../broker/ceremony-gate.js";
import type { CeremonyJournal } from "../broker/ceremony-journal.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { containsForbiddenCardToken, opaqueDriverTargetSchema } from "./protocol.js";

/**
 * Opaque browser backend consumed by `ReplBrokerBridge`.
 * Extends `BrowserDriver` with opaque multi-page, frame inspection, and
 * same-origin evaluation capabilities — never leaking Playwright handles.
 */
export interface ReplDriverBackend extends BrowserDriver {
  listPages(): Promise<OpaquePageInfo[]>;
  currentPage(): Promise<OpaquePageInfo>;
  newPage(opts?: { url?: string }): Promise<OpaquePageInfo>;
  closePage(page: PageHandle): Promise<void>;
  listFrames(page: PageHandle): Promise<OpaqueFrameInfo[]>;
  resolveFrameInfo(
    page: PageHandle,
    frameRef: { frameId?: string; framePath?: string },
  ): Promise<OpaqueFrameInfo | null>;
  evaluate(page: PageHandle, expression: string): Promise<unknown>;
  evaluateInFrame(page: PageHandle, frame: OpaqueFrameInfo, expression: string): Promise<unknown>;
  submitPayment?(
    page: PageHandle,
    target: OpaqueDriverTarget,
    meta: { approvalId: string; submitIntentId: string },
  ): Promise<unknown>;
}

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

/**
 * Broker-side vault provider. Secret resolution methods are invoked ONLY inside
 * the privileged broker process and never serialized across the REPL IPC bridge.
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
    ...pageScopedBase,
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
    ...pageScopedBase,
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
    ...pageScopedBase,
    approvalId: z.string().min(1),
    cardId: z.string().min(1),
    submitIntentId: z.string().min(1),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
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
    ...pageScopedBase,
    approvalId: z.string().min(1).optional(),
    kind: z.enum(["payment", "login", "otp", "submit"]),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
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

/**
 * Privileged broker-side RPC dispatcher for an unprivileged REPL worker.
 *
 * Enforces:
 * - Versioned, schema-validated `browser.*`, `page.*`, and `vault.*` RPCs
 * - `(principal, contextId, pageId, docGen)` handle revalidation at dispatch & delivery
 * - Exclusive ceremony leases with production-side event suppression & buffer drainage
 * - Mid-fill frame/origin/docGen revalidation (zero fill on replaced frame)
 * - Unconditional cross-origin `frame.evaluate` refusal
 * - No per-digit `{{pan:N}}` tokens in `page.type` or `vault.pay`
 * - Durable WAL approval consumption + submission intent journaling (`outcome_unknown` on disconnect/restart)
 * - Structured per-call `BrokerCallReceipt` for every RPC invocation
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
   * Called by `ReplWorkerHost` when the child worker crashes or disconnects.
   * Any in-flight journaled submit immediately becomes `outcome_unknown` in WAL
   * so no retry can trigger a duplicate submit until reconciled.
   */
  onWorkerDisconnect(reason = "worker_disconnected_post_submit"): void {
    for (const approvalId of this.inFlightApprovals) {
      this.disconnectedApprovals.add(approvalId);
      this.journal?.markWorkerDisconnected(approvalId, reason);
    }
    this.journal?.markPrincipalInFlightUnknown(this.principal.clientId, reason);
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

    // Synchronize broker binding table with live page state if not yet registered,
    // then strictly revalidate the caller's (principal, contextId, pageId, docGen).
    try {
      this.authority.revalidateHandle(this.principal, this.sessionId, {
        contextId: liveInfo.handle.contextId,
        pageId: liveInfo.handle.pageId,
        docGen: liveInfo.handle.docGen,
      });
    } catch (err) {
      if (err instanceof BrokerRefusal && err.code === "stale_lease") {
        this.authority.bindSessionHandle(this.principal, this.sessionId, {
          contextId: liveInfo.handle.contextId,
          pageId: liveInfo.handle.pageId,
          docGen: liveInfo.handle.docGen,
          topOrigin: liveInfo.origin,
        });
      } else if (err instanceof BrokerRefusal && err.code === "stale_doc_gen") {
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

  private async resolveLiveFrameBinding(
    handle: PageHandle,
    livePage: OpaquePageInfo,
    framePath?: string,
  ): Promise<FrameBindingActual | null> {
    if (framePath === undefined || framePath === "main") {
      return {
        topOrigin: livePage.origin,
        frameOrigin: livePage.origin,
        framePath: "main",
        frameDocGen: livePage.handle.docGen,
      };
    }
    const info = await this.driver.resolveFrameInfo(handle, { framePath });
    if (info === null) return null;
    return {
      topOrigin: livePage.origin,
      frameOrigin: info.frameOrigin,
      framePath: info.framePath,
      frameDocGen: info.frameDocGen,
    };
  }

  private revalidateDelivery(handle: PageHandle & { readonly docGen: DocumentGeneration }): void {
    this.authority.revalidateHandle(this.principal, this.sessionId, {
      contextId: handle.contextId,
      pageId: handle.pageId,
      docGen: handle.docGen,
    });
  }

  async dispatch(
    callId: string,
    method: BrokerRpcMethod,
    rawParams: Record<string, unknown>,
  ): Promise<RpcDispatchResult> {
    const startedAt = Date.now();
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
        ...(extra?.code !== undefined ? { code: extra.code } : {}),
        ...(extra?.message !== undefined ? { message: extra.message } : {}),
      };
      this.receipts.push(receipt);
      return receipt;
    };

    try {
      // Ensure no conflicting ceremony held by another client is active.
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
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const target = normalizeTarget(parsed.target);
          await this.driver.click({ ...target, method: parsed.method as ClickMethod }, handle);
          this.revalidateDelivery(handle);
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
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const target = normalizeTarget(parsed.target);
          await this.driver.type(target, parsed.text, parsed.sealed, handle);
          this.revalidateDelivery(handle);
          result = { typed: true };
          break;
        }

        case "page.select": {
          const parsed = selectSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const selected = await this.driver.select(
            normalizeTarget(parsed.target),
            parsed.optionMatcher,
            handle,
          );
          this.revalidateDelivery(handle);
          result = { selected: this.authority.ceremonyGate.scrubValue(selected) };
          break;
        }

        case "page.press": {
          const parsed = pressSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          await this.driver.press(parsed.key, handle);
          this.revalidateDelivery(handle);
          result = { pressed: parsed.key };
          break;
        }

        case "page.scroll": {
          const parsed = scrollSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          await this.driver.scroll(
            parsed.direction,
            handle,
            parsed.target !== undefined ? normalizeTarget(parsed.target) : undefined,
          );
          this.revalidateDelivery(handle);
          result = { scrolled: parsed.direction };
          break;
        }

        case "page.screenshot": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal("ceremony_active", "Screenshots are silenced during ceremony");
          }
          const parsed = screenshotSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const image = await this.driver.screenshot(handle);
          this.revalidateDelivery(handle);
          result = { image: this.authority.ceremonyGate.scrubValue(image) };
          break;
        }

        case "page.observe": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal("ceremony_active", "Observations are silenced during ceremony");
          }
          const parsed = observeSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const capture = await this.driver.observe(handle, parsed.settlePage);
          this.revalidateDelivery(handle);
          result = this.authority.ceremonyGate.scrubValue(capture);
          break;
        }

        case "page.frames": {
          const parsed = framesSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const frames = await this.driver.listFrames(handle);
          this.revalidateDelivery(handle);
          result = frames;
          break;
        }

        case "page.evaluate": {
          if (this.authority.ceremonyGate.isCeremonyActive()) {
            throw new BrokerRefusal("ceremony_active", "Evaluation is blocked during ceremony");
          }
          const parsed = evaluateSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const evalResult = await this.driver.evaluate(handle, parsed.expression);
          this.revalidateDelivery(handle);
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
          // Unconditionally hard-block cross-origin frame.evaluate().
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
          this.revalidateDelivery(handle);
          result = this.authority.ceremonyGate.scrubValue(evalResult);
          break;
        }

        case "vault.list": {
          const parsed = vaultListSchema.parse(rawParams);
          const entries = await this.vault.list({
            ...(parsed.service !== undefined ? { service: parsed.service } : {}),
            ...(parsed.origin !== undefined ? { origin: parsed.origin } : {}),
          });
          result = entries;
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

          const recipientOrigin = parsed.recipientFrameOrigin ?? parsed.topOrigin;
          const loginResult = await this.authority.runExclusiveCeremony(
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

              const verifyFrame = async () => {
                const live = (await this.driver.listPages()).find(
                  (p) => p.handle.pageId === handle.pageId,
                );
                if (live === undefined) {
                  throw new BrokerRefusal("frame_replaced_mid_fill", "Page closed mid-login");
                }
                const frameActual = await this.resolveLiveFrameBinding(
                  handle,
                  live,
                  parsed.framePath,
                );
                assertFrameTargetBinding(
                  {
                    topOrigin: parsed.topOrigin,
                    recipientFrameOrigin: recipientOrigin,
                    ...(parsed.framePath !== undefined ? { framePath: parsed.framePath } : {}),
                    ...(parsed.frameDocGen !== undefined
                      ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                      : {}),
                  },
                  frameActual,
                );
              };

              await verifyFrame();
              let fieldsFilled = 0;
              if (parsed.fields.usernameTarget !== undefined) {
                await this.driver.type(
                  normalizeTarget(parsed.fields.usernameTarget),
                  secret.username,
                  false,
                  handle,
                );
                fieldsFilled += 1;
                await verifyFrame();
              }
              await this.driver.type(
                normalizeTarget(parsed.fields.passwordTarget),
                secret.password,
                true,
                handle,
              );
              fieldsFilled += 1;

              let submitted = false;
              if (parsed.fields.submitTarget !== undefined) {
                await verifyFrame();
                if (this.journal !== undefined && parsed.approvalId !== undefined) {
                  const submitIntentId = parsed.submitIntentId ?? `login_${randomUUID()}`;
                  receiptSubmitIntentId = submitIntentId;
                  const consumed = this.journal.consumeApprovalAndRecordIntent({
                    approvalId: parsed.approvalId,
                    submitIntentId,
                    binding: {
                      principal: this.principal,
                      contextId: handle.contextId,
                      pageId: handle.pageId,
                      docGen: handle.docGen,
                      topOrigin: pageInfo.origin,
                      recipientFrameOrigin: recipientOrigin,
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
                await this.driver.click(
                  { ...normalizeTarget(parsed.fields.submitTarget), method: "click" },
                  handle,
                );
                submitted = true;
                if (
                  this.journal !== undefined &&
                  parsed.approvalId !== undefined &&
                  !this.disconnectedApprovals.has(parsed.approvalId)
                ) {
                  this.journal.markSettled(parsed.approvalId, "succeeded", {
                    fieldsFilled,
                    submitted: true,
                  });
                }
                if (parsed.approvalId !== undefined) {
                  this.inFlightApprovals.delete(parsed.approvalId);
                }
              }

              return {
                authenticated: true,
                recipientOrigin,
                fieldsFilled,
                submitted,
              };
            },
          );
          result = loginResult;
          break;
        }

        case "vault.otp": {
          const parsed = vaultOtpSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          const recipientOrigin = parsed.recipientFrameOrigin ?? parsed.topOrigin;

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
              const otp = await this.vault.resolveOtpSecret(parsed.sourceId, parsed.topOrigin);
              if (otp === null) {
                throw new BrokerRefusal("otp_unavailable", "No OTP code available for origin");
              }
              // Register OTP in the session scrubber and inject directly via broker;
              // NEVER return the raw OTP code across the RPC bridge.
              this.authority.ceremonyGate.registerSecretMarker(otp.code);
              const live = (await this.driver.listPages()).find(
                (p) => p.handle.pageId === handle.pageId,
              );
              const frameActual =
                live === undefined
                  ? null
                  : await this.resolveLiveFrameBinding(handle, live, parsed.framePath);
              assertFrameTargetBinding(
                {
                  topOrigin: parsed.topOrigin,
                  recipientFrameOrigin: recipientOrigin,
                  ...(parsed.framePath !== undefined ? { framePath: parsed.framePath } : {}),
                  ...(parsed.frameDocGen !== undefined
                    ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                    : {}),
                },
                frameActual,
              );
              await this.driver.type(normalizeTarget(parsed.target), otp.code, true, handle);
              let submitted = false;
              if (parsed.submitTarget !== undefined) {
                await this.driver.click(
                  { ...normalizeTarget(parsed.submitTarget), method: "click" },
                  handle,
                );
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

          // Check durable WAL journal BEFORE touching the browser: if this approval
          // or submitIntentId is already outcome_unknown or dispatched, refuse
          // duplicate submission immediately with zero fill and zero dispatch.
          if (this.journal !== undefined) {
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
          }

          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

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
              const card = await this.vault.resolveCardSecret(parsed.cardId, parsed.approvalId);
              if (card === null) {
                throw new BrokerRefusal(
                  "card_not_available",
                  `Card ${parsed.cardId} is not authorized for approval ${parsed.approvalId}`,
                );
              }
              // Install session-persistent output mask BEFORE any keystroke touches the page.
              this.authority.ceremonyGate.registerCardMask({ pan: card.pan, cvv: card.cvv });

              const verifyTargetFrame = async () => {
                const live = (await this.driver.listPages()).find(
                  (p) => p.handle.pageId === handle.pageId,
                );
                if (live === undefined) {
                  throw new BrokerRefusal("frame_replaced_mid_fill", "Page closed mid-payment");
                }
                const frameActual = await this.resolveLiveFrameBinding(
                  handle,
                  live,
                  parsed.framePath,
                );
                assertFrameTargetBinding(
                  {
                    topOrigin: parsed.topOrigin,
                    recipientFrameOrigin: parsed.recipientFrameOrigin,
                    ...(parsed.framePath !== undefined ? { framePath: parsed.framePath } : {}),
                    ...(parsed.frameDocGen !== undefined
                      ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                      : {}),
                  },
                  frameActual,
                );
              };

              // Revalidate BEFORE any card field write.
              await verifyTargetFrame();
              await this.driver.type(
                normalizeTarget(parsed.fields.panTarget),
                card.pan,
                true,
                handle,
              );

              // Revalidate AGAIN before CVV write so mid-fill frame replacement aborts cleanly.
              await verifyTargetFrame();
              await this.driver.type(
                normalizeTarget(parsed.fields.cvvTarget),
                card.cvv,
                true,
                handle,
              );

              if (parsed.fields.expMonthTarget !== undefined && card.expMonth !== undefined) {
                await verifyTargetFrame();
                await this.driver.type(
                  normalizeTarget(parsed.fields.expMonthTarget),
                  card.expMonth,
                  false,
                  handle,
                );
              }
              if (parsed.fields.expYearTarget !== undefined && card.expYear !== undefined) {
                await verifyTargetFrame();
                await this.driver.type(
                  normalizeTarget(parsed.fields.expYearTarget),
                  card.expYear,
                  false,
                  handle,
                );
              }
              if (parsed.fields.holderTarget !== undefined && card.holder !== undefined) {
                await verifyTargetFrame();
                await this.driver.type(
                  normalizeTarget(parsed.fields.holderTarget),
                  card.holder,
                  false,
                  handle,
                );
              }

              // Final revalidation before write-ahead commit + submit dispatch.
              await verifyTargetFrame();

              if (this.journal !== undefined) {
                const consumed = this.journal.consumeApprovalAndRecordIntent({
                  approvalId: parsed.approvalId,
                  submitIntentId: parsed.submitIntentId,
                  binding: {
                    principal: this.principal,
                    contextId: handle.contextId,
                    pageId: handle.pageId,
                    docGen: handle.docGen,
                    topOrigin: pageInfo.origin,
                    recipientFrameOrigin: parsed.recipientFrameOrigin,
                  },
                  detail: {
                    cardId: parsed.cardId,
                    ...(parsed.amountCents !== undefined
                      ? { amountCents: parsed.amountCents }
                      : {}),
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
              } else {
                receiptDispatchCount = 1;
              }

              const submitTarget = normalizeTarget(parsed.fields.submitTarget);
              if (this.driver.submitPayment !== undefined) {
                await this.driver.submitPayment(handle, submitTarget, {
                  approvalId: parsed.approvalId,
                  submitIntentId: parsed.submitIntentId,
                });
              } else {
                await this.driver.click({ ...submitTarget, method: "click" }, handle);
              }

              if (this.disconnectedApprovals.has(parsed.approvalId)) {
                this.inFlightApprovals.delete(parsed.approvalId);
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Worker disconnected after submit dispatch for ${parsed.approvalId}`,
                );
              }

              this.journal?.markSettled(parsed.approvalId, "succeeded", {
                submitIntentId: parsed.submitIntentId,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
              });
              this.inFlightApprovals.delete(parsed.approvalId);

              return {
                submitted: true,
                approvalId: parsed.approvalId,
                submitIntentId: parsed.submitIntentId,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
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
          const approvalId = parsed.approvalId ?? `appr_${randomUUID()}`;
          receiptApprovalId = approvalId;
          if (this.journal !== undefined) {
            const rec = this.journal.recordApproval({
              approvalId,
              kind: parsed.kind,
              binding: {
                principal: this.principal,
                contextId: handle.contextId,
                pageId: handle.pageId,
                docGen: handle.docGen,
                topOrigin: parsed.topOrigin,
                recipientFrameOrigin: parsed.recipientFrameOrigin,
              },
              ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
            });
            result = {
              approvalId: rec.approvalId,
              status: rec.status,
              topOrigin: rec.topOrigin,
              recipientFrameOrigin: rec.recipientFrameOrigin,
            };
          } else {
            result = {
              approvalId,
              status: "pending",
              topOrigin: parsed.topOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
            };
          }
          break;
        }

        case "vault.revoke": {
          const parsed = vaultRevokeSchema.parse(rawParams);
          receiptApprovalId = parsed.approvalId;
          if (this.journal !== undefined) {
            const existing = this.journal.getApproval(parsed.approvalId);
            if (existing === null) {
              throw new BrokerRefusal("not_found", `Unknown approval ${parsed.approvalId}`);
            }
            if (existing.status !== "pending") {
              throw new BrokerRefusal(
                "cannot_revoke",
                `Approval ${parsed.approvalId} is ${existing.status} and cannot be revoked`,
              );
            }
            this.journal.markSettled(
              parsed.approvalId,
              "aborted",
              { revoked: true },
              parsed.reason ?? "revoked_by_caller",
            );
          }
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
        const message = `Invalid RPC arguments for ${method}: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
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
        const receipt = recordReceipt(status, { code: error.code, message: error.message });
        return { ok: false, error: { code: error.code, message: error.message }, receipt };
      }
      const message = error instanceof Error ? error.message : String(error);
      const receipt = recordReceipt("refused", { code: "broker_execution_failed", message });
      return { ok: false, error: { code: "broker_execution_failed", message }, receipt };
    }
  }
}
