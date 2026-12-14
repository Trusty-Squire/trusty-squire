import type { Browser, Page } from "playwright";

export function launchMobileShareViewer(executablePath: string): Promise<{
  browser: Browser;
  page: Page;
}>;
