import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLI_EXIT_RUNTIME_ERROR,
  CLI_EXIT_USAGE_ERROR,
  parseExecArgs,
  parseReplArgs,
  runReplCli,
} from "../../../cli/repl-cli.js";
import type { SessionGuard } from "../../../session-guard.js";
import {
  BrowserController,
  buildBackgroundBrowserLaunchArgs,
  buildBackgroundBrowserSpawnOptions,
} from "../../browser.js";
import { BrokerAuthority } from "../../broker/authority.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import {
  EphemeralIdleReaper,
  MultiProfileBrokerCustody,
  PROFILE_BROKER_OWNER_FILE,
  fenceStaleProfileOwner,
} from "../../broker/runtime.js";
import { asDocumentGeneration, asOpaqueContextId, asOpaquePageId } from "../../driver/types.js";
import {
  acquireProfileOperationGuard,
  isSystemChromeDefaultProfileDir,
  resolveNamedProfileDir,
  validateNamedProfileSlug,
} from "../../profile.js";
import {
  ReplBrokerBridge,
  type ReplDriverBackend,
  type ReplVaultProvider,
} from "../broker-bridge.js";

const testGuard: SessionGuard = {
  bind: async () => ({
    account_id: "acct_m2_test",
    agent_session_token: "tok_m2_test",
    api_base_url: "https://api.m2.test",
    saved_at: new Date().toISOString(),
  }),
  inspect: async () => ({ problem: null }),
  boundAccountId: () => "acct_m2_test",
} as unknown as SessionGuard;

function captureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    stream,
    read: () => Buffer.concat(chunks).toString("utf8"),
  };
}

describe("Milestone 2: named profile validation & path safety", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ts-m2-profiles-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("accepts valid profile slugs and resolves strictly under the managed profiles root", () => {
    for (const slug of ["personal", "work", "qa-1_staging", "a", "0abc_def-9"]) {
      expect(validateNamedProfileSlug(slug)).toBe(slug);
      expect(resolveNamedProfileDir(slug, { profilesRootDir: root })).toBe(join(root, slug));
    }
  });

  it("rejects path traversal, absolute paths, uppercase, and malformed slugs with typed invalid_profile before touching disk", () => {
    const invalidNames = [
      "",
      "../default",
      "../../etc/passwd",
      "work/nested",
      "work\\nested",
      "/tmp/work",
      "C:\\Users\\chrome",
      "Personal",
      "-leading-dash",
      "_leading-underscore",
      "has space",
      "bad.dot",
      "null\0byte",
      "a".repeat(49),
    ];

    for (const bad of invalidNames) {
      let caught: unknown;
      try {
        resolveNamedProfileDir(bad, { profilesRootDir: root });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BrokerRefusal);
      expect((caught as BrokerRefusal).code).toBe("invalid_profile");
    }
    expect(existsSync(join(root, "default"))).toBe(false);
    expect(existsSync(join(root, "work"))).toBe(false);
  });

  it("rejects symlinks planted inside profiles root that escape the root directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "ts-m2-outside-"));
    try {
      symlinkSync(outside, join(root, "escape"));
      let caught: unknown;
      try {
        resolveNamedProfileDir("escape", { profilesRootDir: root });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BrokerRefusal);
      expect((caught as BrokerRefusal).code).toBe("invalid_profile");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("detects and refuses system Chrome default user-data directories across macOS, Linux, and Windows", () => {
    const home = homedir();
    expect(
      isSystemChromeDefaultProfileDir(
        join(home, "Library", "Application Support", "Google", "Chrome"),
      ),
    ).toBe(true);
    expect(isSystemChromeDefaultProfileDir(join(home, ".config", "google-chrome"))).toBe(true);
    expect(
      isSystemChromeDefaultProfileDir(
        join(home, "AppData", "Local", "Google", "Chrome", "User Data"),
      ),
    ).toBe(true);
    expect(isSystemChromeDefaultProfileDir(join(root, "work"))).toBe(false);

    let caught: unknown;
    try {
      resolveNamedProfileDir("work", {
        profilesRootDir: join(home, ".config", "google-chrome"),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrokerRefusal);
    expect((caught as BrokerRefusal).code).toBe("invalid_profile");
  });
});

describe("Milestone 2: cross-platform silent background launch flags", () => {
  it("builds non-focus-stealing background launch args for darwin, linux, and win32", () => {
    const darwin = buildBackgroundBrowserLaunchArgs({ platform: "darwin", mode: "background" });
    expect(darwin).toContain("--headless=new");
    expect(darwin).toContain("--mute-audio");
    expect(darwin).toContain("--disable-notifications");
    expect(darwin).toContain("--use-mock-keychain");
    expect(darwin).toContain("--disable-features=MediaRouter");
    expect(darwin).not.toContain("--enable-automation");

    const linux = buildBackgroundBrowserLaunchArgs({ platform: "linux", mode: "background" });
    expect(linux).toContain("--headless=new");
    expect(linux).toContain("--mute-audio");
    expect(linux).toContain("--disable-notifications");
    expect(linux).toContain("--password-store=basic");
    expect(linux).not.toContain("--enable-automation");

    const win32 = buildBackgroundBrowserLaunchArgs({ platform: "win32", mode: "background" });
    expect(win32).toContain("--headless=new");
    expect(win32).toContain("--mute-audio");
    expect(win32).toContain("--disable-notifications");
    expect(win32).toContain("--disable-background-mode");
    expect(win32).not.toContain("--enable-automation");

    expect(buildBackgroundBrowserSpawnOptions("darwin")).toEqual({
      detached: true,
      windowsHide: false,
    });
    expect(buildBackgroundBrowserSpawnOptions("linux")).toEqual({
      detached: true,
      windowsHide: false,
    });
    expect(buildBackgroundBrowserSpawnOptions("win32")).toEqual({
      detached: false,
      windowsHide: true,
    });
  });

  it("supports headed offscreen background fallback and foreground handoff mode", () => {
    const darwinOffscreen = buildBackgroundBrowserLaunchArgs({
      platform: "darwin",
      mode: "background",
      headlessNew: false,
    });
    expect(darwinOffscreen).not.toContain("--headless=new");
    expect(darwinOffscreen).toContain("--window-position=-32000,-32000");
    expect(darwinOffscreen).toContain("--no-startup-window");

    const winOffscreen = buildBackgroundBrowserLaunchArgs({
      platform: "win32",
      mode: "background",
      headlessNew: false,
    });
    expect(winOffscreen).toContain("--window-position=-32000,-32000");
    expect(winOffscreen).toContain("--start-minimized");

    const foreground = buildBackgroundBrowserLaunchArgs({
      platform: "darwin",
      mode: "foreground",
    });
    expect(foreground).not.toContain("--headless=new");
    expect(foreground).not.toContain("--window-position=-32000,-32000");
    expect(foreground).toContain("--disable-blink-features=AutomationControlled");
  });
});

describe("Milestone 2: multi-profile concurrency, stale-lock fencing vs profile_busy, and idle reaper", () => {
  let root: string;
  let defaultDir: string;
  let profilesDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ts-m2-custody-"));
    defaultDir = join(root, "default-profile");
    profilesDir = join(root, "profiles");
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("coalesces simultaneous acquires on the same durable profile under one launch & OS lease and keeps default profile backward-compatible", async () => {
    let startCalls = 0;
    let leaseCalls = 0;
    let resolveStart!: () => void;
    const startGate = new Promise<void>((r) => {
      resolveStart = r;
    });
    const startSpy = vi.spyOn(BrowserController.prototype, "start").mockImplementation(async () => {
      startCalls += 1;
      if (startCalls === 1) await startGate;
    });
    const attachSpy = vi
      .spyOn(BrowserController, "attachSessionPage")
      .mockImplementation(async () => ({
        closeOwnPagesOnly: vi.fn(async () => "closed" as const),
      }) as unknown as BrowserController);
    vi.spyOn(BrowserController.prototype, "close").mockResolvedValue("closed");
    vi.spyOn(BrowserController.prototype, "isConnected").mockReturnValue(true);

    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      preAcquiredProfiles: [defaultDir],
      acquireProfileLease: (dir) => {
        leaseCalls += 1;
        return acquireProfileOperationGuard(dir);
      },
    });

    const p1 = custody.acquire({ profile: "work", background: true });
    const p2 = custody.acquire({ profile: "work" });
    setTimeout(resolveStart, 20);
    const [a, b] = await Promise.all([p1, p2]);

    expect(startCalls).toBe(1);
    expect(leaseCalls).toBe(1);
    expect(a.profile).toBe("work");
    expect(b.profile).toBe("work");
    expect(a.profileDir).toBe(join(profilesDir, "work"));
    expect(b.profileDir).toBe(join(profilesDir, "work"));

    // Omitted profile routes to default profile (1.2.xx backward-compatibility) without contending with `work`.
    const def = await custody.acquire({});
    expect(def.profile).toBeUndefined();
    expect(def.profileDir).toBe(defaultDir);
    expect(startCalls).toBe(2);
    expect(attachSpy).toHaveBeenCalledTimes(3);

    await custody.release(a.browser);
    await custody.release(b.browser);
    await custody.release(def.browser);
    expect(await custody.close()).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(2);
  });

  it("fences stale crashed broker metadata and dead SingletonLock, while refusing live foreign Chrome with profile_busy", async () => {
    const workDir = join(profilesDir, "work");
    mkdirSync(workDir, { recursive: true });

    // 1. Write stale broker metadata (dead PID + orphaned Chrome identity) + dead SingletonLock.
    writeFileSync(
      join(workDir, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: 2147483640,
        start_time: "99999999",
        chrome: {
          host: hostname(),
          pid: 2147483641,
          start_time: "99999998",
          user_data_dir: workDir,
        },
        updated_at: new Date().toISOString(),
      }),
    );
    symlinkSync(`${hostname()}-2147483641`, join(workDir, "SingletonLock"));

    const fenced = await fenceStaleProfileOwner(workDir);
    expect(fenced.fencedStaleMetadata).toBe(true);
    expect(fenced.fencedStaleSingletonLock).toBe(true);
    expect(existsSync(join(workDir, PROFILE_BROKER_OWNER_FILE))).toBe(false);

    // 2. Live foreign process holding SingletonLock -> must refuse with `profile_busy`.
    rmSync(join(workDir, "SingletonLock"), { force: true });
    symlinkSync(`${hostname()}-${process.pid}`, join(workDir, "SingletonLock"));
    await expect(fenceStaleProfileOwner(workDir)).rejects.toMatchObject({
      code: "profile_busy",
    });

    // 3. Competing live broker holding OS SQLite lock -> must refuse with `profile_busy`.
    rmSync(join(workDir, "SingletonLock"), { force: true });
    const competingLease = acquireProfileOperationGuard(workDir);
    try {
      const custody = new MultiProfileBrokerCustody({
        defaultProfileDir: defaultDir,
        profilesRootDir: profilesDir,
      });
      await expect(custody.acquire({ profile: "work" })).rejects.toMatchObject({
        code: "profile_busy",
      });
      expect(await custody.close()).toBe(true);
    } finally {
      competingLease.release();
    }
  });

  it("defers ephemeral idle reaping during active page.share or ceremony pins and reaps deterministically after both clear", async () => {
    vi.useFakeTimers();
    const reaper = new EphemeralIdleReaper();
    const reaped = vi.fn(async () => undefined);

    reaper.register("eph_1", { idleTtlMs: 1_000, onReap: reaped });

    const unpinShare = reaper.pin("eph_1", "share", "share_1");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(reaped).not.toHaveBeenCalled();
    expect(reaper.isDeferred("eph_1")).toBe(true);
    expect(reaper.has("eph_1")).toBe(true);

    const unpinCeremony = reaper.pin("eph_1", "ceremony", "ceremony_1");
    unpinShare();
    await Promise.resolve();
    expect(reaped).not.toHaveBeenCalled();
    expect(reaper.isPinned("eph_1")).toBe(true);

    unpinCeremony();
    await vi.advanceTimersByTimeAsync(0);
    expect(reaped).toHaveBeenCalledTimes(1);
    expect(reaper.has("eph_1")).toBe(false);
  });

  it("refuses page.share during an active ceremony lease and protects ephemeral browser.newContext across active share until stopShare", async () => {
    vi.useFakeTimers();
    const authority = new BrokerAuthority();
    const principal = { agentId: "agent_m2", clientId: "client_m2" };
    const ctx1 = asOpaqueContextId("ctx_main");
    const page1 = asOpaquePageId("page_main");
    const ephCtx = asOpaqueContextId("ctx_eph_1");
    const ephPage = asOpaquePageId("page_eph_1");
    let ephClosed = false;

    const pages = [
      {
        handle: { contextId: ctx1, pageId: page1, docGen: asDocumentGeneration(1) },
        url: "https://shop.example/",
        origin: "https://shop.example",
      },
    ];

    const driver: ReplDriverBackend = {
      listPages: async () => [...pages],
      currentPage: async () => pages[0]!,
      newPage: async () => pages[0]!,
      closePage: async () => undefined,
      newContext: async ({ url } = {}) => {
        const created = {
          handle: { contextId: ephCtx, pageId: ephPage, docGen: asDocumentGeneration(1) },
          url: url ?? "https://ephemeral.example/",
          origin: "https://ephemeral.example",
        };
        pages.push(created);
        return created;
      },
      closeContext: async (contextId) => {
        if (contextId === ephCtx) {
          ephClosed = true;
          const idx = pages.findIndex((p) => p.handle.contextId === ephCtx);
          if (idx >= 0) pages.splice(idx, 1);
          return true;
        }
        return false;
      },
      listFrames: async () => [],
      resolveFrameInfo: async () => null,
      evaluate: async () => null,
      evaluateInFrame: async () => null,
      navigate: async () => undefined,
      click: async () => undefined,
      type: async () => undefined,
      select: async () => "",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () => ({ url: "https://shop.example/", title: "Shop", elements: [] } as never),
    };

    const vault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => null,
      resolveOtpSecret: async () => null,
      resolveCardSecret: async () => null,
    };

    const stopShareSpy = vi.fn(async () => ({ stopped: true }));
    const sessionId = await authority.open(principal, async () => ({
      targetId: "t1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));

    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver,
      vault,
      defaultEphemeralIdleTtlMs: 500,
      liveShare: {
        startShare: async () => ({
          url: "https://share.test/s/token123/",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          control: "agent",
        }),
        stopShare: stopShareSpy,
      },
    });

    const created = await bridge.dispatch("c_newctx", "browser.newContext", {
      ephemeral: true,
      url: "https://ephemeral.example/",
    });
    expect(created.ok).toBe(true);
    expect(created.result).toMatchObject({
      contextId: ephCtx,
      pageId: ephPage,
      ephemeral: true,
    });

    // While a payment ceremony lease is active, `page.share` MUST be refused with `ceremony_active`.
    const lease = authority.ceremonyGate.acquireLease({
      principal,
      sessionId,
      contextId: ephCtx,
      pageId: ephPage,
      docGen: asDocumentGeneration(1),
      kind: "payment",
    });
    const refusedDuringCeremony = await bridge.dispatch("c_share_refused", "page.share", {
      contextId: ephCtx,
      pageId: ephPage,
      reason: "Attempt share during payment fill",
    });
    expect(refusedDuringCeremony.ok).toBe(false);
    expect(refusedDuringCeremony.error?.code).toBe("ceremony_active");
    authority.ceremonyGate.releaseLease(lease.leaseId);

    // Start `page.share` -> typed `needs_owner_action` status & receipt.
    const shared = await bridge.dispatch("c_share_ok", "page.share", {
      contextId: ephCtx,
      pageId: ephPage,
      reason: "Complete OS passkey",
    });
    expect(shared.ok).toBe(true);
    expect(shared.receipt.status).toBe("needs_owner_action");
    expect(shared.receipt.shareUrl).toBe("https://share.test/s/token123/");
    expect(shared.result).toMatchObject({
      status: "needs_owner_action",
      reason: "Complete OS passkey",
      shareUrl: "https://share.test/s/token123/",
      receiptId: "c_share_ok",
    });

    // Advance well past ephemeral idle TTL while share is active -> context MUST survive.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ephClosed).toBe(false);
    expect(bridge.isEphemeralContextTracked(ephCtx)).toBe(true);

    // Stop share -> share pin releases and overdue ephemeral context reaps deterministically.
    const stopped = await bridge.dispatch("c_stop_share", "page.stopShare", {
      contextId: ephCtx,
      pageId: ephPage,
    });
    expect(stopped.ok).toBe(true);
    expect(stopShareSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ephClosed).toBe(true);

    bridge.close("test_done");
  });
});

describe("Milestone 2: CLI flag parsing for --profile and --ephemeral", () => {
  it("parses --profile and --ephemeral for both repl and exec", () => {
    expect(parseReplArgs(["--profile", "work", "--url", "https://example.com"])).toMatchObject({
      profile: "work",
      ephemeral: false,
      url: "https://example.com",
    });
    expect(parseReplArgs(["--ephemeral", "-e", "return 1"])).toMatchObject({
      ephemeral: true,
      code: "return 1",
    });
    expect(parseExecArgs(["--profile=personal", "-e", "return 2"])).toMatchObject({
      profile: "personal",
      ephemeral: false,
      code: "return 2",
    });
    expect(parseExecArgs(["--ephemeral", "script.js"])).toMatchObject({
      ephemeral: true,
      filePath: "script.js",
    });
  });

  it("rejects combining --profile with --ephemeral and rejects invalid profile slugs in CLI", async () => {
    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runReplCli(
      ["exec", "--profile", "work", "--ephemeral", "-e", "return 1", "--json"],
      { stdout: out1.stream, stderr: err1.stream, isTTY: false, guard: testGuard },
    );
    expect(code1).toBe(CLI_EXIT_USAGE_ERROR);
    expect(JSON.parse(out1.read()).error.code).toBe("invalid_arguments");

    const out2 = captureStream();
    const err2 = captureStream();
    const code2 = await runReplCli(
      ["exec", "--profile", "../escape", "-e", "return 1", "--json"],
      { stdout: out2.stream, stderr: err2.stream, isTTY: false, guard: testGuard },
    );
    expect(code2).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(out2.read()).error.code).toBe("invalid_profile");
  });
});
