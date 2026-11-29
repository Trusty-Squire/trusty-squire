import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ShieldServerHandle } from "./server.js";
import type { RunnerExecutionReport } from "./types.js";

export type SupportedRunnerId = "vanilla-playwright" | "squire-tool" | "squire-drive";

export const DEFAULT_RUNNERS: readonly SupportedRunnerId[] = [
  "vanilla-playwright",
  "squire-tool",
  "squire-drive",
];

interface SquireFrameTarget {
  framePath: string;
  frameOrigin: string;
  frameUrl: string;
}

type SquireDriverTarget =
  | { kind: "selector"; selector: string }
  | { kind: "frame"; frame: SquireFrameTarget; selector: string };

interface SquireObservedElement {
  framePath?: string | null;
  frameOrigin?: string | null;
  frameUrl?: string | null;
}

interface SquireObservation {
  elements?: SquireObservedElement[];
}

interface SquireBrowserControllerInstance {
  readonly channel: string | null;
  readonly launchMode: string;
  readonly stealthProfile: string;
  start(): Promise<void>;
  goto(
    url: string,
    page?: unknown,
    readiness?: "domcontentloaded" | "document-ready",
  ): Promise<void>;
  extractBrowserUseObservation(page?: unknown, settlePage?: boolean): Promise<SquireObservation>;
  withDispatchPacing<T>(pacing: unknown, fn: () => Promise<T>): Promise<T>;
  type(target: SquireDriverTarget, text: string, sealed?: boolean): Promise<void>;
  select(target: SquireDriverTarget, optionMatcher?: string): Promise<string>;
  scroll(direction: "up" | "down" | "top" | "bottom"): Promise<void>;
  click(target: SquireDriverTarget & { method: "click" | "js_click" }): Promise<void>;
  close(): Promise<unknown>;
}

interface SquireBrowserModule {
  BrowserController: new (opts?: {
    profileDir?: string;
    humanize?: boolean;
  }) => SquireBrowserControllerInstance;
  TOOL_DISPATCH_PACING: unknown;
  DRIVE_DISPATCH_PACING: unknown;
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
    value === "squire-tool" ||
    value === "squire-drive"
  );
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

async function loadSquireBrowserModule(): Promise<SquireBrowserModule> {
  // Resolve relative to packages/shield/{src,dist}/runners.{ts,js} -> apps/mcp/dist/bot/browser.js
  // Dynamic variable URL keeps packages/shield compile-time independent of apps/mcp.
  const moduleUrl = new URL("../../../apps/mcp/dist/bot/browser.js", import.meta.url);
  const modulePath = fileURLToPath(moduleUrl);
  try {
    await access(modulePath);
  } catch {
    throw new Error(
      `Trusty Squire built output not found at ${modulePath}. Run "pnpm --filter @trusty-squire/mcp build" first.`,
    );
  }
  const href = moduleUrl.href;
  return (await import(href)) as SquireBrowserModule;
}

function findIframeTarget(observation: SquireObservation): SquireFrameTarget | null {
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

export async function runSquireTarget(
  server: ShieldServerHandle,
  mode: "tool" | "drive",
): Promise<RunnerExecutionReport> {
  const runnerName: SupportedRunnerId = mode === "drive" ? "squire-drive" : "squire-tool";
  const started = Date.now();
  const profileDir = await mkdtemp(join(tmpdir(), `shield-${runnerName}-`));

  let controller: SquireBrowserControllerInstance | null = null;
  let reportPromise: ReturnType<ShieldServerHandle["waitForReport"]> | null = null;

  try {
    const mod = await loadSquireBrowserModule();
    const pacing = mode === "drive" ? mod.DRIVE_DISPATCH_PACING : mod.TOOL_DISPATCH_PACING;

    controller = new mod.BrowserController({ profileDir });
    await controller.start();

    server.setActiveRunnerContext({
      runnerName,
      channel: controller.channel ?? "bundled-chromium",
      launchMode: controller.launchMode,
      stealthProfile: controller.stealthProfile,
    });

    reportPromise = server.waitForReport(60_000);

    await controller.goto(server.url, undefined, "document-ready");

    // Exercise Squire's real page observation hook just as live sessions do before acting.
    const observation = await controller.extractBrowserUseObservation(undefined, true);
    const iframeTarget = findIframeTarget(observation);

    await controller.withDispatchPacing(pacing, async () => {
      await controller!.type({ kind: "selector", selector: "#full-name" }, SYNTHETIC_FORM.fullName);
      await controller!.type({ kind: "selector", selector: "#email" }, SYNTHETIC_FORM.email);
      await controller!.select(
        { kind: "selector", selector: "#role" },
        SYNTHETIC_FORM.roleLabel,
      );
      await controller!.scroll("down");

      if (iframeTarget !== null) {
        await controller!.type(
          { kind: "frame", frame: iframeTarget, selector: "#iframe-code" },
          SYNTHETIC_FORM.inviteCode,
        );
        await controller!.click({
          kind: "frame",
          frame: iframeTarget,
          selector: "#iframe-confirm",
          method: "click",
        });
      } else {
        process.stderr.write(
          `[shield] warning: ${runnerName} could not locate /iframe.html target in observation; skipping iframe verification step\n`,
        );
      }

      await controller!.click({
        kind: "selector",
        selector: "#terms",
        method: "click",
      });
      await controller!.click({
        kind: "selector",
        selector: "#submit-btn",
        method: "click",
      });
    });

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
    if (controller !== null) {
      await controller.close().catch(() => undefined);
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runTargetById(
  server: ShieldServerHandle,
  runner: SupportedRunnerId,
): Promise<RunnerExecutionReport> {
  if (runner === "vanilla-playwright") return await runVanillaPlaywright(server);
  if (runner === "squire-tool") return await runSquireTarget(server, "tool");
  return await runSquireTarget(server, "drive");
}
