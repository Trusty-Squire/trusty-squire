import type { BrowserController } from "../browser.js";
import {
  isPageHandle,
  type BrowserDriver,
  type ClickMethod,
  type ContextHandle,
  type DriverScreenshot,
  type OpaqueDriverTarget,
  type PageCapture,
  type PageHandle,
} from "./types.js";

function assertExplicitPageHandle(page: PageHandle): PageHandle {
  if (!isPageHandle(page)) {
    throw new Error("explicit_page_handle_required");
  }
  return page;
}

/**
 * Strict opaque adapter over `BrowserController`.
 *
 * Guarantees that:
 * - No Playwright `Page` or `ElementHandle` ever crosses the driver boundary.
 * - Every verb — including `screenshot(page)` — requires an explicit, valid `PageHandle`.
 * - Every `PageHandle` is revalidated against contextId/pageId/docGen on dispatch.
 */
export class OpaqueBrowserDriverAdapter implements BrowserDriver {
  constructor(private readonly controller: BrowserController) {}

  contextHandle(): ContextHandle {
    return this.controller.contextHandle();
  }

  activePageHandle(): PageHandle {
    return this.controller.pageHandle();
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
    return await this.controller.screenshot(assertExplicitPageHandle(page));
  }

  async observe(page: PageHandle, settlePage?: boolean): Promise<PageCapture> {
    return await this.controller.observe(assertExplicitPageHandle(page), settlePage);
  }
}

export function createOpaqueBrowserDriver(
  controller: BrowserController,
): OpaqueBrowserDriverAdapter {
  return new OpaqueBrowserDriverAdapter(controller);
}
