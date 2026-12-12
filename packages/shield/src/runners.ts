import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ShieldServerHandle } from "./server.js";
import type { RunnerExecutionReport, ShieldRunnerId } from "./types.js";

export type SupportedRunnerId = ShieldRunnerId;

export const DEFAULT_RUNNERS: readonly SupportedRunnerId[] = [
  "vanilla-playwright",
  "squirewright-ax",
  "squirewright-full",
  "squirewright-fast",
];

const RUNNER_ALIASES: ReadonlyMap<string, SupportedRunnerId> = new Map([
  ["playwright", "vanilla-playwright"],
  ["squirewright", "squirewright-ax"],
]);

interface SquireFrameTarget {
  framePath: string;
  frameOrigin: string;
  frameUrl: string;
}

type SquireDriverTarget =
  | { kind: "selector"; selector: string }
  | { kind: "frame"; frame: SquireFrameTarget; selector: string };

interface SquirePageHandle {
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen?: number;
}

interface SquirePageInfo {
  readonly handle: SquirePageHandle;
  readonly url: string;
}

interface SquireFrameInfo {
  readonly frameId: string;
  readonly framePath: string;
  readonly frameOrigin: string;
  readonly frameUrl: string;
  readonly isMainFrame: boolean;
}

interface SquireObservedElement {
  framePath?: string | null;
  frameOrigin?: string | null;
  frameUrl?: string | null;
}

interface SquireObservation {
  elements?: SquireObservedElement[];
}

export type SquirewrightObserveMode = "ax" | "full";

interface SquirewrightLaunchOptions {
  profileDir?: string;
  humanize?: boolean;
}

interface SquirewrightDriverInstance {
  readonly transportKind: "pipe" | "websocket";
  currentPage(): Promise<SquirePageInfo>;
  listFrames(page: SquirePageHandle): Promise<SquireFrameInfo[]>;
  navigate(url: string, page: SquirePageHandle): Promise<void>;
  observe(
    page: SquirePageHandle,
    options?: { settlePage?: boolean; mode?: SquirewrightObserveMode },
  ): Promise<SquireObservation>;
  type(
    target: SquireDriverTarget,
    text: string,
    sealed: boolean | undefined,
    page: SquirePageHandle,
  ): Promise<void>;
  select(
    target: SquireDriverTarget,
    optionMatcher: string | undefined,
    page: SquirePageHandle,
  ): Promise<string>;
  scroll(direction: "up" | "down" | "top" | "bottom", page: SquirePageHandle): Promise<void>;
  click(
    target: SquireDriverTarget & { method: "click" | "js_click" },
    page: SquirePageHandle,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface SquirewrightDriverModule {
  SquirewrightDriver: {
    launch(opts?: SquirewrightLaunchOptions): Promise<SquirewrightDriverInstance>;
  };
  resolveSquirewrightChromeBinary?: () => string | null;
}

const SYNTHETIC_FORM = {
  fullName: "Alex Rivera",
  email: "alex@example.com",
  roleValue: "developer",
  roleLabel: "Developer",
  inviteCode: "SHIELD-2026",
} as const;

export function isSupportedRunnerId(value: string): value is SupportedRunnerId {
  return (
    value === "vanilla-playwright" ||
    value === "squirewright-ax" ||
    value === "squirewright-full" ||
    value === "squirewright-fast"
  );
}

export function normalizeRunnerId(value: string): SupportedRunnerId | null {
  const trimmed = value.trim();
  if (isSupportedRunnerId(trimmed)) return trimmed;
  return RUNNER_ALIASES.get(trimmed) ?? null;
}

export async function runVanillaPlaywright(
  server: ShieldServerHandle,
): Promise<RunnerExecutionReport> {
  const runnerName: SupportedRunnerId = "vanilla-playwright";
  const started = Date.now();
  const playwright = await import("playwright");

  let browser: Awaited<ReturnType<typeof playwright.chromium.launch>> | null = null;
  let reportPromise: ReturnType<ShieldServerHandle["waitForReport"]> | null = null;

  try {
    let channel = "bundled-chromium";
    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch (launchErr) {
      const msg = launchErr instanceof Error ? launchErr.message : String(launchErr);
      if (msg.includes("Executable doesn't exist") || msg.includes("playwright install")) {
        browser = await playwright.chromium.launch({ headless: true, channel: "chrome" });
        channel = "chrome";
      } else {
        throw launchErr;
      }
    }

    server.setActiveRunnerContext({
      runnerName,
      channel,
      launchMode: "headless",
      stealthProfile: "none",
    });

    reportPromise = server.waitForReport(30_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(server.url, { waitUntil: "domcontentloaded" });

    // Vanilla Playwright typical automation pattern (positive control)
    await page.fill("#full-name", SYNTHETIC_FORM.fullName);
    await page.fill("#email", SYNTHETIC_FORM.email);
    await page.selectOption("#role", SYNTHETIC_FORM.roleValue);
    await page.evaluate(() => {
      (globalThis as unknown as { scrollBy: (x: number, y: number) => void }).scrollBy(0, 520);
    });

    const frame = page.frameLocator("#shield-frame");
    await frame.locator("#iframe-code").fill(SYNTHETIC_FORM.inviteCode);
    await frame.locator("#iframe-confirm").click();

    await page.click("#terms");
    await page.click("#submit-btn");

    const record = await reportPromise;
    return {
      runnerName,
      durationMs: Date.now() - started,
      scorecard: record.scorecard,
    };
  } catch (err) {
    if (reportPromise !== null) {
      void reportPromise.catch(() => undefined);
    }
    return {
      runnerName,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (browser !== null) {
      await browser.close().catch(() => undefined);
    }
  }
}

export async function loadSquirewrightDriverModule(
  moduleUrl: URL = new URL("../../../apps/mcp/dist/bot/driver/index.js", import.meta.url),
): Promise<SquirewrightDriverModule> {
  // Resolve relative to packages/shield/{src,dist}/runners.{ts,js} -> apps/mcp/dist/bot/driver/index.js
  // Dynamic variable URL keeps packages/shield compile-time independent of apps/mcp.
  const modulePath = fileURLToPath(moduleUrl);
  try {
    await access(modulePath);
  } catch {
    throw new Error(
      `Trusty Squire built driver output not found at ${modulePath}. Run "pnpm --filter @trusty-squire/mcp build" first.`,
    );
  }
  const href = moduleUrl.href;
  return (await import(href)) as SquirewrightDriverModule;
}

function findIframeTargetFromObservation(observation: SquireObservation): SquireFrameTarget | null {
  const elements = observation.elements ?? [];
  for (const el of elements) {
    if (
      typeof el.framePath === "string" &&
      el.framePath.length > 0 &&
      typeof el.frameOrigin === "string" &&
      typeof el.frameUrl === "string" &&
      el.frameUrl.includes("/iframe.html")
    ) {
      return {
        framePath: el.framePath,
        frameOrigin: el.frameOrigin,
        frameUrl: el.frameUrl,
      };
    }
  }
  return null;
}

function findIframeTargetFromFrames(frames: readonly SquireFrameInfo[]): SquireFrameTarget | null {
  for (const frame of frames) {
    if (!frame.isMainFrame && frame.frameUrl.includes("/iframe.html")) {
      return {
        framePath: frame.framePath,
        frameOrigin: frame.frameOrigin,
        frameUrl: frame.frameUrl,
      };
    }
  }
  return null;
}

function describeChromeChannel(binaryPath: string | null | undefined): string {
  if (typeof binaryPath !== "string" || binaryPath.length === 0) return "stock-chrome";
  if (/google[- ]chrome/i.test(binaryPath)) return "chrome";
  if (/chromium/i.test(binaryPath)) return "chromium";
  return "stock-chrome";
}

export interface SquirewrightRunnerConfig {
  runnerName: Exclude<SupportedRunnerId, "vanilla-playwright">;
  observeMode: SquirewrightObserveMode;
  humanize?: boolean;
}

export async function runSquirewrightTarget(
  server: ShieldServerHandle,
  config: SquirewrightRunnerConfig,
): Promise<RunnerExecutionReport> {
  const { runnerName, observeMode, humanize } = config;
  const started = Date.now();
  const profileDir = await mkdtemp(join(tmpdir(), `shield-${runnerName}-`));

  let driver: SquirewrightDriverInstance | null = null;
  let reportPromise: ReturnType<ShieldServerHandle["waitForReport"]> | null = null;

  try {
    const mod = await loadSquirewrightDriverModule();
    const channel = describeChromeChannel(mod.resolveSquirewrightChromeBinary?.());

    driver = await mod.SquirewrightDriver.launch({
      profileDir,
      ...(humanize !== undefined ? { humanize } : {}),
    });

    server.setActiveRunnerContext({
      runnerName,
      channel,
      launchMode: `cdp-${driver.transportKind}`,
      stealthProfile: humanize === false ? `squirewright-${observeMode}-fast` : `squirewright-${observeMode}`,
    });

    reportPromise = server.waitForReport(60_000);

    const initialPage = await driver.currentPage();
    await driver.navigate(server.url, initialPage.handle);
    const { handle: page } = await driver.currentPage();

    // Exercise Squirewright's real page observation hook just as live sessions do before acting.
    const observation = await driver.observe(page, { settlePage: true, mode: observeMode });
    let iframeTarget = findIframeTargetFromObservation(observation);
    if (iframeTarget === null) {
      const frames = await driver.listFrames(page);
      iframeTarget = findIframeTargetFromFrames(frames);
    }

    await driver.type(
      { kind: "selector", selector: "#full-name" },
      SYNTHETIC_FORM.fullName,
      false,
      page,
    );
    await driver.type(
      { kind: "selector", selector: "#email" },
      SYNTHETIC_FORM.email,
      false,
      page,
    );
    await driver.select(
      { kind: "selector", selector: "#role" },
      SYNTHETIC_FORM.roleLabel,
      page,
    );
    await driver.scroll("down", page);

    if (iframeTarget !== null) {
      await driver.type(
        { kind: "frame", frame: iframeTarget, selector: "#iframe-code" },
        SYNTHETIC_FORM.inviteCode,
        false,
        page,
      );
      await driver.click(
        {
          kind: "frame",
          frame: iframeTarget,
          selector: "#iframe-confirm",
          method: "click",
        },
        page,
      );
    } else {
      process.stderr.write(
        `[shield] warning: ${runnerName} could not locate /iframe.html target; skipping iframe verification step\n`,
      );
    }

    await driver.click(
      {
        kind: "selector",
        selector: "#terms",
        method: "click",
      },
      page,
    );
    await driver.click(
      {
        kind: "selector",
        selector: "#submit-btn",
        method: "click",
      },
      page,
    );

    const record = await reportPromise;
    return {
      runnerName,
      durationMs: Date.now() - started,
      scorecard: record.scorecard,
    };
  } catch (err) {
    if (reportPromise !== null) {
      void reportPromise.catch(() => undefined);
    }
    return {
      runnerName,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (driver !== null) {
      await driver.close().catch(() => undefined);
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runTargetById(
  server: ShieldServerHandle,
  runner: SupportedRunnerId,
): Promise<RunnerExecutionReport> {
  if (runner === "vanilla-playwright") return await runVanillaPlaywright(server);
  if (runner === "squirewright-full") {
    return await runSquirewrightTarget(server, {
      runnerName: "squirewright-full",
      observeMode: "full",
    });
  }
  if (runner === "squirewright-fast") {
    return await runSquirewrightTarget(server, {
      runnerName: "squirewright-fast",
      observeMode: "ax",
      humanize: false,
    });
  }
  if (runner === "squirewright-ax") {
    return await runSquirewrightTarget(server, {
      runnerName: "squirewright-ax",
      observeMode: "ax",
    });
  }
  throw new Error(`Unknown runner "${String(runner)}". Supported: ${DEFAULT_RUNNERS.join(", ")}`);
}
