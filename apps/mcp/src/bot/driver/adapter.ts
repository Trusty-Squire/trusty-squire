import type { BrowserController } from "../browser.js";
import {
  isPageHandle,
  type ClickMethod,
  type ContextHandle,
  type DriverScreenshot,
  type FrameTarget,
  type ObserveMode,
  type ObserveOptions,
  type OpaqueContextId,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageInfo,
  type OpaqueTargetRef,
  type PageCapture,
  type PageHandle,
  type ReplDriverBackend,
} from "./types.js";

function assertExplicitPageHandle(page: PageHandle): PageHandle {
  if (!isPageHandle(page)) {
    throw new Error("explicit_page_handle_required");
  }
  return page;
}

/**
 * Strict opaque adapter over `BrowserController` implementing the full
 * `ReplDriverBackend` (and `BrowserDriver`) contract.
 *
 * Guarantees that:
 * - No Playwright `Page` or `ElementHandle` ever crosses the driver boundary.
 * - Every verb — including `screenshot(page)` — requires an explicit, valid `PageHandle`.
 * - Every `PageHandle` and pinned `FrameTarget` is revalidated against live
 *   `contextId`, `pageId`, `docGen`, `frameOrigin`, and `frameDocGen` on dispatch.
 */
export class OpaqueBrowserDriverAdapter implements ReplDriverBackend {
  constructor(private readonly controller: BrowserController) {}

  contextHandle(): ContextHandle {
    return this.controller.contextHandle();
  }

  activePageHandle(): PageHandle {
    return this.controller.pageHandle();
  }

  async listPages(): Promise<OpaquePageInfo[]> {
    return this.controller.listOpaquePages();
  }

  async currentPage(): Promise<OpaquePageInfo> {
    return this.controller.opaquePageInfo();
  }

  async newPage(opts?: { url?: string }): Promise<OpaquePageInfo> {
    return await this.controller.openOpaquePage(opts);
  }

  async closePage(page: PageHandle): Promise<void> {
    return await this.controller.closeOpaquePage(assertExplicitPageHandle(page));
  }

  async newContext(opts?: { ephemeral?: boolean; url?: string }): Promise<OpaquePageInfo> {
    return await this.controller.openOpaqueContext(opts);
  }

  async closeContext(contextId: OpaqueContextId): Promise<boolean> {
    return await this.controller.closeOpaqueContext(contextId);
  }

  async listFrames(page: PageHandle): Promise<OpaqueFrameInfo[]> {
    return this.controller.listOpaqueFrames(assertExplicitPageHandle(page));
  }

  async resolveFrameInfo(
    page: PageHandle,
    frameRef: { frameId?: string; framePath?: string },
  ): Promise<OpaqueFrameInfo | null> {
    return this.controller.resolveOpaqueFrameInfo(assertExplicitPageHandle(page), frameRef);
  }

  async resolveTargetRefInfo(
    page: PageHandle,
    ref: OpaqueTargetRef,
  ): Promise<{ selector: string; frame?: FrameTarget } | null> {
    return this.controller.resolveTargetRefInfo(assertExplicitPageHandle(page), ref);
  }

  async evaluate(page: PageHandle, expression: string): Promise<unknown> {
    return await this.controller.evaluateOnPage(assertExplicitPageHandle(page), expression);
  }

  async evaluateInFrame(
    page: PageHandle,
    frame: OpaqueFrameInfo,
    expression: string,
  ): Promise<unknown> {
    return await this.controller.evaluateInPinnedFrame(
      assertExplicitPageHandle(page),
      frame,
      expression,
    );
  }

  async navigate(url: string, page: PageHandle): Promise<void> {
    return await this.controller.navigate(url, assertExplicitPageHandle(page));
  }

  async click(
    target: OpaqueDriverTarget & { method: ClickMethod },
    page: PageHandle,
  ): Promise<void> {
    return await this.controller.click(target, assertExplicitPageHandle(page));
  }

  async type(
    target: OpaqueDriverTarget,
    text: string,
    sealed: boolean | undefined,
    page: PageHandle,
  ): Promise<void> {
    return await this.controller.type(target, text, sealed, assertExplicitPageHandle(page));
  }

  async select(
    target: OpaqueDriverTarget,
    optionMatcher: string | undefined,
    page: PageHandle,
  ): Promise<string> {
    return await this.controller.select(target, optionMatcher, assertExplicitPageHandle(page));
  }

  async press(key: string, page: PageHandle): Promise<void> {
    return await this.controller.press(key, assertExplicitPageHandle(page));
  }

  async scroll(
    direction: "up" | "down" | "top" | "bottom",
    page: PageHandle,
    element?: OpaqueDriverTarget,
  ): Promise<void> {
    return await this.controller.scroll(direction, assertExplicitPageHandle(page), element);
  }

  async screenshot(page: PageHandle): Promise<DriverScreenshot> {
    // Always use the masked PNG capture path for REPL screenshots so released
    // card pixels are composited out even if DOM text/inputs hold card digits.
    return await this.controller.captureMaskedScreenshot(assertExplicitPageHandle(page));
  }

  async observe(
    page: PageHandle,
    settleOrOptions?: boolean | ObserveOptions,
    _mode?: ObserveMode,
  ): Promise<PageCapture> {
    const settlePage =
      typeof settleOrOptions === "object" && settleOrOptions !== null
        ? settleOrOptions.settlePage
        : settleOrOptions;
    return await this.controller.observe(assertExplicitPageHandle(page), settlePage);
  }

  async listPendingDialogs(
    page: PageHandle,
  ): Promise<Array<{ id: string; type: string; message: string; defaultPrompt?: string }>> {
    assertExplicitPageHandle(page);
    return this.controller.nativeDialogs.evidence().map((d) => ({
      id: d.id,
      type: d.type,
      message: d.text,
      ...(d.default_value.length > 0 ? { defaultPrompt: d.default_value } : {}),
    }));
  }

  async answerPendingDialog(
    page: PageHandle,
    action: "accept" | "dismiss",
    options?: { dialogId?: string; promptText?: string },
  ): Promise<{ dialogId: string; action: "accept" | "dismiss" }> {
    assertExplicitPageHandle(page);
    const pending = this.controller.nativeDialogs.evidence();
    const target =
      options?.dialogId !== undefined
        ? pending.find((d) => d.id === options.dialogId)
        : pending[0];
    if (target === undefined) {
      throw new Error("stale_native_dialog");
    }
    await this.controller.nativeDialogs.answer(target.id, action, options?.promptText);
    return { dialogId: target.id, action };
  }
}

export function createOpaqueBrowserDriver(
  controller: BrowserController,
): OpaqueBrowserDriverAdapter {
  return new OpaqueBrowserDriverAdapter(controller);
}
