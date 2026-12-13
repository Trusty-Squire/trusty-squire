// Session-local tab isolation view over a shared `SquirewrightDriver`.
//
// Zero Patchright/Playwright imports.
// Ensures concurrent broker sessions sharing one per-profile Chrome cell never
// see or mutate each other's tabs, keep independent `currentPage()` state, and
// enroll only popups opened by their own tabs.

import type {
  ActionTabLineageDelta,
  ActionTabLineageEntry,
  ClickMethod,
  DriverScreenshot,
  FrameTarget,
  ObserveMode,
  ObserveOptions,
  OpaqueContextId,
  LocalCaptchaHookOptions,
  OpaqueDriverTarget,
  OpaqueFrameInfo,
  OpaquePageId,
  OpaquePageInfo,
  OpaqueTargetRef,
  PageCapture,
  PageHandle,
  ReplDriverBackend,
} from "../types.js";
import type { SquirewrightDriver } from "./driver.js";

/**
 * Isolated per-session `ReplDriverBackend` view backed by a shared
 * `SquirewrightDriver`. Tracks its own owned tabs and active page independently
 * from sibling sessions on the same Chrome profile cell.
 */
export class SquirewrightSessionView implements ReplDriverBackend {
  private readonly ownedPageIds = new Set<OpaquePageId>();
  private readonly ownedContextIds = new Set<OpaqueContextId>();
  private activePageId: OpaquePageId;

  constructor(
    private readonly driver: SquirewrightDriver,
    initialPageId: OpaquePageId,
    private readonly allowedCookieOrigins: ReadonlySet<string> | null = null,
  ) {
    this.ownedPageIds.add(initialPageId);
    this.activePageId = initialPageId;
  }

  /** Adopt any newly opened popup whose opener target belongs to one of this session's tabs. */
  private async syncSessionPages(): Promise<OpaquePageInfo[]> {
    const allPages = await this.driver.listPages();
    const ownedTargetIds = new Set<string>();
    for (const pageId of this.ownedPageIds) {
      const info = this.driver.getPageOwnershipInfo(pageId);
      if (info !== null) ownedTargetIds.add(info.targetId);
    }

    // Fixed-point loop so popup-of-popup also enrolls in the owning session.
    let changed = true;
    while (changed) {
      changed = false;
      for (const p of allPages) {
        if (this.ownedPageIds.has(p.handle.pageId)) continue;
        if (this.ownedContextIds.has(p.handle.contextId)) {
          this.ownedPageIds.add(p.handle.pageId);
          const info = this.driver.getPageOwnershipInfo(p.handle.pageId);
          if (info !== null) ownedTargetIds.add(info.targetId);
          changed = true;
          continue;
        }
        const info = this.driver.getPageOwnershipInfo(p.handle.pageId);
        if (
          info?.openerTargetId !== null &&
          info !== null &&
          ownedTargetIds.has(info.openerTargetId)
        ) {
          this.ownedPageIds.add(p.handle.pageId);
          ownedTargetIds.add(info.targetId);
          if (
            this.allowedCookieOrigins !== null &&
            !this.driver.hasAllowedCookieOriginsForPage(p.handle.pageId)
          ) {
            await this.driver.setPageAllowedCookieOrigins(
              p.handle.pageId,
              this.allowedCookieOrigins,
            );
          }
          changed = true;
        }
      }
    }

    const liveIds = new Set(allPages.map((p) => p.handle.pageId));
    for (const pageId of [...this.ownedPageIds]) {
      if (!liveIds.has(pageId)) this.ownedPageIds.delete(pageId);
    }

    const owned = allPages.filter((p) => this.ownedPageIds.has(p.handle.pageId));
    if (!this.ownedPageIds.has(this.activePageId) && owned.length > 0) {
      this.activePageId = owned[0]!.handle.pageId;
    }
    return owned;
  }

  private async assertOwnedPage(handle: PageHandle): Promise<void> {
    if (this.ownedPageIds.has(handle.pageId)) return;
    await this.syncSessionPages();
    if (!this.ownedPageIds.has(handle.pageId)) {
      throw new Error("stale_page_handle: page does not belong to this session");
    }
  }

  /** Close all tabs and ephemeral contexts owned by this session view. */
  async closeOwnedPages(): Promise<void> {
    const owned = await this.syncSessionPages().catch(() => []);
    for (const p of owned) {
      this.ownedPageIds.delete(p.handle.pageId);
      // Keep `allowedCookieOrigins` interception active until `closePage`
      // finishes destroying the target so unload/pagehide requests stay scoped.
      await this.driver
        .closePage({ contextId: p.handle.contextId, pageId: p.handle.pageId })
        .catch(() => undefined);
    }
    for (const ctxId of [...this.ownedContextIds]) {
      this.ownedContextIds.delete(ctxId);
      await this.driver.closeContext(ctxId).catch(() => undefined);
    }
  }

  async listPages(): Promise<OpaquePageInfo[]> {
    return await this.syncSessionPages();
  }

  async currentPage(): Promise<OpaquePageInfo> {
    const owned = await this.syncSessionPages();
    const active = owned.find((p) => p.handle.pageId === this.activePageId) ?? owned[0];
    if (active === undefined) {
      throw new Error("stale_page_handle: session has no live page");
    }
    this.activePageId = active.handle.pageId;
    return active;
  }

  async newPage(opts?: { url?: string }): Promise<OpaquePageInfo> {
    const created = await this.driver.newPage({
      ...opts,
      ...(this.allowedCookieOrigins !== null
        ? { allowedCookieOrigins: this.allowedCookieOrigins }
        : {}),
    });
    this.ownedPageIds.add(created.handle.pageId);
    this.activePageId = created.handle.pageId;
    return created;
  }

  async closePage(page: PageHandle): Promise<void> {
    await this.assertOwnedPage(page);
    this.ownedPageIds.delete(page.pageId);
    await this.driver.closePage(page);
    await this.syncSessionPages();
  }

  async newContext(opts?: { ephemeral?: boolean; url?: string }): Promise<OpaquePageInfo> {
    const created = await this.driver.newContext({
      ...opts,
      ...(this.allowedCookieOrigins !== null
        ? { allowedCookieOrigins: this.allowedCookieOrigins }
        : {}),
    });
    this.ownedContextIds.add(created.handle.contextId);
    this.ownedPageIds.add(created.handle.pageId);
    this.activePageId = created.handle.pageId;
    return created;
  }

  async closeContext(contextId: OpaqueContextId): Promise<boolean> {
    if (!this.ownedContextIds.has(contextId)) return false;
    this.ownedContextIds.delete(contextId);
    return await this.driver.closeContext(contextId);
  }

  async refreshPageInfo(page: PageHandle): Promise<OpaquePageInfo> {
    await this.assertOwnedPage(page);
    return await this.driver.refreshPageInfo(page);
  }

  async listFrames(page: PageHandle): Promise<OpaqueFrameInfo[]> {
    await this.assertOwnedPage(page);
    return await this.driver.listFrames(page);
  }

  async resolveFrameInfo(
    page: PageHandle,
    frameRef: { frameId?: string; framePath?: string },
  ): Promise<OpaqueFrameInfo | null> {
    await this.assertOwnedPage(page);
    return await this.driver.resolveFrameInfo(page, frameRef);
  }

  async resolveTargetRefInfo(
    page: PageHandle,
    ref: OpaqueTargetRef,
  ): Promise<{
    selector: string;
    frame?: FrameTarget;
    preserveRef?: boolean;
    stale?: boolean;
    nodeIdentity?: string;
  } | null> {
    await this.assertOwnedPage(page);
    return await this.driver.resolveTargetRefInfo(page, ref);
  }

  async readCaptureElement(
    page: PageHandle,
    target: OpaqueDriverTarget,
  ): Promise<{ value: string; tag: string }> {
    await this.assertOwnedPage(page);
    return await this.driver.readCaptureElement(page, target);
  }

  async readInputValue(page: PageHandle, target: OpaqueDriverTarget): Promise<string> {
    await this.assertOwnedPage(page);
    return await this.driver.readInputValue(page, target);
  }

  async fillOtpGroup(
    page: PageHandle,
    targets: readonly OpaqueDriverTarget[],
    values: readonly string[],
    expectedOrigin: string,
  ): Promise<void> {
    await this.assertOwnedPage(page);
    await this.driver.fillOtpGroup(page, targets, values, expectedOrigin);
  }

  async captureDocumentCopyWrite(
    page: PageHandle,
    target: OpaqueDriverTarget,
  ): Promise<{ value: string } | null> {
    await this.assertOwnedPage(page);
    return await this.driver.captureDocumentCopyWrite(page, target);
  }

  async waitForPendingActionLineage(actionId: string, maxWaitMs?: number): Promise<void> {
    await this.driver.waitForPendingActionLineage(actionId, maxWaitMs);
  }

  beginActionLineage(
    actionId: string,
    openerPageId: OpaquePageId,
    options?: { awaitInputDispatch?: boolean },
  ): () => ActionTabLineageDelta {
    const finishRaw = this.driver.beginActionLineage(actionId, openerPageId, options);
    return () => {
      const raw = finishRaw();
      const belongsToSession = (entry: {
        pageId: OpaquePageId;
        contextId: OpaqueContextId;
        openerPageId?: OpaquePageId | null;
      }): boolean =>
        this.ownedPageIds.has(entry.pageId) ||
        this.ownedContextIds.has(entry.contextId) ||
        (entry.openerPageId !== undefined &&
          entry.openerPageId !== null &&
          this.ownedPageIds.has(entry.openerPageId));

      const openedPages = raw.openedPages.filter((entry) => {
        if (belongsToSession(entry)) {
          if (!entry.closed) this.ownedPageIds.add(entry.pageId);
          return true;
        }
        return false;
      });
      const closedPages = raw.closedPages.filter((entry) => {
        const match = belongsToSession(entry) || openedPages.some((o) => o.pageId === entry.pageId);
        if (match) this.ownedPageIds.delete(entry.pageId);
        return match;
      });
      return {
        openerPageId: raw.openerPageId,
        triggeringActionId: raw.triggeringActionId,
        openedPages,
        closedPages,
      };
    };
  }

  drainLineageEvents(): {
    openedPages: ActionTabLineageEntry[];
    closedPages: ActionTabLineageEntry[];
  } {
    return this.driver.drainLineageEvents((entry) => {
      const owned =
        this.ownedPageIds.has(entry.pageId) ||
        this.ownedContextIds.has(entry.contextId) ||
        (entry.openerPageId !== undefined &&
          entry.openerPageId !== null &&
          this.ownedPageIds.has(entry.openerPageId));
      if (owned) {
        if (entry.closed) {
          this.ownedPageIds.delete(entry.pageId);
        } else {
          this.ownedPageIds.add(entry.pageId);
        }
      }
      return owned;
    });
  }

  async navigate(url: string, page: PageHandle): Promise<void> {
    await this.assertOwnedPage(page);
    await this.driver.navigate(url, page);
  }

  async click(
    target: OpaqueDriverTarget & { method: ClickMethod },
    page: PageHandle,
  ): Promise<void> {
    await this.assertOwnedPage(page);
    await this.driver.click(target, page);
  }

  async type(
    target: OpaqueDriverTarget,
    text: string,
    sealed: boolean | undefined,
    page: PageHandle,
  ): Promise<void> {
    await this.assertOwnedPage(page);
    await this.driver.type(target, text, sealed, page);
  }

  async select(
    target: OpaqueDriverTarget,
    optionMatcher: string | undefined,
    page: PageHandle,
  ): Promise<string> {
    await this.assertOwnedPage(page);
    return await this.driver.select(target, optionMatcher, page);
  }

  async press(key: string, page: PageHandle): Promise<void> {
    await this.assertOwnedPage(page);
    await this.driver.press(key, page);
  }

  async scroll(
    direction: "up" | "down" | "top" | "bottom",
    page: PageHandle,
    element?: OpaqueDriverTarget,
  ): Promise<void> {
    await this.assertOwnedPage(page);
    await this.driver.scroll(direction, page, element);
  }

  async screenshot(page: PageHandle): Promise<DriverScreenshot> {
    await this.assertOwnedPage(page);
    return await this.driver.screenshot(page);
  }

  async observe(
    page: PageHandle,
    settleOrOptions?: boolean | ObserveOptions,
    mode?: ObserveMode,
  ): Promise<PageCapture> {
    await this.assertOwnedPage(page);
    return await this.driver.observe(page, settleOrOptions, mode);
  }

  async evaluate(page: PageHandle, expression: string): Promise<unknown> {
    await this.assertOwnedPage(page);
    return await this.driver.evaluate(page, expression);
  }

  async evaluateInFrame(
    page: PageHandle,
    frame: OpaqueFrameInfo,
    expression: string,
  ): Promise<unknown> {
    await this.assertOwnedPage(page);
    return await this.driver.evaluateInFrame(page, frame, expression);
  }

  async attemptLocalCaptcha(page: PageHandle, options?: LocalCaptchaHookOptions) {
    await this.assertOwnedPage(page);
    return await this.driver.attemptLocalCaptcha(page, {
      ...(options?.screenshotsBlocked === true ? { screenshotsBlocked: true } : {}),
      ...(options?.lastClick !== undefined ? { lastClick: options.lastClick } : {}),
    });
  }

  async listPendingDialogs(page: PageHandle) {
    await this.assertOwnedPage(page);
    return await this.driver.listPendingDialogs(page);
  }

  async answerPendingDialog(
    page: PageHandle,
    action: "accept" | "dismiss",
    options?: { dialogId?: string; promptText?: string },
  ) {
    await this.assertOwnedPage(page);
    return await this.driver.answerPendingDialog(page, action, options);
  }
}
