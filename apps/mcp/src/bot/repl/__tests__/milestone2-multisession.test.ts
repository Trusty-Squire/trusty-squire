import { ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { ReplToolRuntime } from "../../../tools/repl.js";
import {
  BrowserController,
  buildBackgroundBrowserLaunchArgs,
  buildBackgroundBrowserSpawnOptions,
  buildPersistentContextIgnoreDefaultArgs,
} from "../../browser.js";
import { getChromium } from "../../browser-process-runtime.js";
import { BrokerAuthority } from "../../broker/authority.js";
import {
  installBrokerBrowserCustody,
  resetBrokerBrowserCustodyForTest,
} from "../../broker/custody.js";
import { CeremonyJournal } from "../../broker/ceremony-journal.js";
import { drainStaleNamedProfilesAtStartup } from "../../broker/daemon.js";
import { OperatorForwarder } from "../../broker/forwarder.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BROKER_CAPABILITIES } from "../../broker/protocol.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import {
  BrokerRuntime,
  EphemeralIdleReaper,
  MAX_EPHEMERAL_IDLE_TTL_MS,
  MultiProfileBrokerCustody,
  PROFILE_BROKER_OWNER_FILE,
  fenceStaleProfileOwner,
  type ProfileBrokerOwnerMetadata,
} from "../../broker/runtime.js";
import { listenBroker } from "../../broker/transport.js";
import {
  buildSquirewrightLaunchArgs,
  launchSquirewrightChrome,
} from "../../driver/squirewright/launcher.js";
import { asDocumentGeneration, asOpaqueContextId, asOpaquePageId } from "../../driver/types.js";
import {
  acquireProfileOperationGuard,
  darwinPsEnv,
  findMarkedProfileProcesses,
  isPidAlive,
  isSystemChromeDefaultProfileDir,
  OPERATOR_BROWSER_MARKER_FLAG,
  parseWindowsCommandLine,
  processBirthIdentity,
  processHasOperatorMarker,
  processProfileState,
  profileDeviceIdentity,
  profileOperationIsLocked,
  profileProcessIdentity,
  profileProcessIdentityState,
  resolveNamedProfileDir,
  signalProfileProcess,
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

  it("rejects symlinks planted inside profiles root that escape the root directory or alias another named profile", () => {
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

      // Alias between two managed profile names (`work -> personal`) MUST also be rejected.
      const personalDir = join(root, "personal");
      mkdirSync(personalDir, { recursive: true });
      symlinkSync(personalDir, join(root, "work"));
      let aliasErr: unknown;
      try {
        resolveNamedProfileDir("work", { profilesRootDir: root });
      } catch (err) {
        aliasErr = err;
      }
      expect(aliasErr).toBeInstanceOf(BrokerRefusal);
      expect((aliasErr as BrokerRefusal).code).toBe("invalid_profile");

      // Distinct valid names resolve to distinct physical device identities.
      rmSync(join(root, "work"), { force: true });
      const resolvedPersonal = resolveNamedProfileDir("personal", { profilesRootDir: root });
      const resolvedWork = resolveNamedProfileDir("work", { profilesRootDir: root });
      expect(resolvedPersonal).not.toBe(resolvedWork);
      expect(profileDeviceIdentity(resolvedPersonal)).not.toBe(
        profileDeviceIdentity(resolvedWork),
      );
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
    expect(darwin).not.toContain("--use-mock-keychain");
    expect(darwin).not.toContain("--password-store=basic");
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
    expect(foreground).not.toContain("--use-mock-keychain");
    expect(foreground).not.toContain("--password-store=basic");
    expect(foreground).toContain("--disable-blink-features=AutomationControlled");
  });

  it("keeps darwin keychain flags identical between headed and background launches across both drivers and attaches launch markers", () => {
    const keychainFlags = (args: readonly string[]): string[] =>
      args.filter(
        (flag) => flag === "--use-mock-keychain" || flag.startsWith("--password-store="),
      );

    const patchrightBgHeadless = buildBackgroundBrowserLaunchArgs({
      platform: "darwin",
      mode: "background",
      headlessNew: true,
    });
    const patchrightBgOffscreen = buildBackgroundBrowserLaunchArgs({
      platform: "darwin",
      mode: "background",
      headlessNew: false,
    });
    const patchrightFg = buildBackgroundBrowserLaunchArgs({
      platform: "darwin",
      mode: "foreground",
    });
    const swBgHeadless = buildSquirewrightLaunchArgs({
      profileDir: "/tmp/squire-darwin-test",
      platform: "darwin",
      background: true,
      headless: true,
    });
    const swBgOffscreen = buildSquirewrightLaunchArgs({
      profileDir: "/tmp/squire-darwin-test",
      platform: "darwin",
      background: true,
      headless: false,
    });
    const swHeaded = buildSquirewrightLaunchArgs({
      profileDir: "/tmp/squire-darwin-test",
      platform: "darwin",
      background: false,
      headless: false,
    });

    expect(keychainFlags(patchrightBgHeadless)).toEqual([]);
    expect(keychainFlags(patchrightBgOffscreen)).toEqual([]);
    expect(keychainFlags(patchrightFg)).toEqual([]);
    expect(keychainFlags(swBgHeadless)).toEqual([]);
    expect(keychainFlags(swBgOffscreen)).toEqual([]);
    expect(keychainFlags(swHeaded)).toEqual([]);

    const swLinux = buildSquirewrightLaunchArgs({
      profileDir: "/tmp/squire-linux-test",
      platform: "linux",
      background: true,
      headless: true,
      launchMarker: "marker-abc-123",
    });
    expect(keychainFlags(swLinux)).toEqual(["--password-store=basic"]);
    expect(swLinux).toContain(`${OPERATOR_BROWSER_MARKER_FLAG}marker-abc-123`);
  });

  it("strips Patchright default mock-keychain flags on macOS persistent fallback launches and verifies effective argv", async () => {
    expect(buildPersistentContextIgnoreDefaultArgs("darwin")).toEqual([
      "--use-mock-keychain",
      "--password-store=basic",
    ]);
    expect(buildPersistentContextIgnoreDefaultArgs("linux")).toBeUndefined();

    // 1. Verify BrowserController's persistent-context fallback passes `ignoreDefaultArgs`
    //    on darwin when launching with a credentialed proxy (the broker fallback path).
    const tmpRoot = mkdtempSync(join(tmpdir(), "ts-m2-patchright-argv-"));
    const dummyProxy = createServer((_req, res) => res.writeHead(200).end("ok"));
    await new Promise<void>((resolve) => dummyProxy.listen(0, "127.0.0.1", resolve));
    const dummyProxyPort = (dummyProxy.address() as AddressInfo).port;
    try {
      const darwinProfile = join(tmpRoot, "darwin-fallback-profile");
      mkdirSync(darwinProfile, { recursive: true });
      const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      let capturedLaunchOptions: Record<string, unknown> | undefined;
      const chromium = getChromium();
      const launchSpy = vi
        .spyOn(chromium, "launchPersistentContext")
        .mockImplementationOnce((async (_dir: string, options?: Record<string, unknown>) => {
          capturedLaunchOptions = options;
          throw new Error("stop_after_capturing_options");
        }) as unknown as typeof chromium.launchPersistentContext);
      try {
        const ctrl = new BrowserController({
          profileDir: darwinProfile,
          background: true,
          proxyUrl: `http://alice:secret@127.0.0.1:${dummyProxyPort}`,
        });
        await expect(ctrl.start()).rejects.toThrow("stop_after_capturing_options");
      } finally {
        launchSpy.mockRestore();
        platformSpy.mockRestore();
      }
      expect(capturedLaunchOptions).toBeDefined();
      expect(capturedLaunchOptions!.ignoreDefaultArgs).toEqual([
        "--use-mock-keychain",
        "--password-store=basic",
      ]);
      expect(capturedLaunchOptions!.args as string[]).not.toContain("--use-mock-keychain");
      expect(capturedLaunchOptions!.args as string[]).not.toContain("--password-store=basic");

      // 2. Verify live Patchright `launchPersistentContext` actually strips BOTH defaults
      //    from the effective argv passed to the spawned browser executable.
      const fakeChrome = join(tmpRoot, "dump-argv.sh");
      const rawArgsFile = join(tmpRoot, "raw-argv.txt");
      const filteredArgsFile = join(tmpRoot, "filtered-argv.txt");
      writeFileSync(
        fakeChrome,
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$DUMP_ARGV_FILE"\nexit 1\n',
        { mode: 0o755 },
      );
      chmodSync(fakeChrome, 0o755);

      const darwinBgArgs = buildBackgroundBrowserLaunchArgs({
        platform: "darwin",
        mode: "background",
        headlessNew: true,
      });

      // Control: without ignoreDefaultArgs, Patchright injects both mock-keychain flags.
      await expect(
        chromium.launchPersistentContext(join(tmpRoot, "prof-raw"), {
          executablePath: fakeChrome,
          headless: true,
          args: darwinBgArgs,
          env: { ...process.env, DUMP_ARGV_FILE: rawArgsFile },
        }),
      ).rejects.toThrow();
      const rawArgv = readFileSync(rawArgsFile, "utf8").split("\n").filter(Boolean);
      expect(rawArgv).toContain("--use-mock-keychain");
      expect(rawArgv).toContain("--password-store=basic");

      // With our darwin ignoreDefaultArgs, Patchright strips BOTH flags from effective argv.
      await expect(
        chromium.launchPersistentContext(join(tmpRoot, "prof-filtered"), {
          executablePath: fakeChrome,
          headless: true,
          ignoreDefaultArgs: buildPersistentContextIgnoreDefaultArgs("darwin") as string[],
          args: darwinBgArgs,
          env: { ...process.env, DUMP_ARGV_FILE: filteredArgsFile },
        }),
      ).rejects.toThrow();
      const filteredArgv = readFileSync(filteredArgsFile, "utf8").split("\n").filter(Boolean);
      expect(filteredArgv).not.toContain("--use-mock-keychain");
      expect(filteredArgv).not.toContain("--password-store=basic");
    } finally {
      dummyProxy.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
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
    const p2 = custody.acquire({ profile: "work", background: true });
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

    // 3. Competing live broker holding OS SQLite lock -> must refuse with `profile_busy`,
    //    must retry lease acquisition (not stick on a cached rejected promise), must NOT
    //    delete the competing owner's metadata on close, and must recover once released.
    rmSync(join(workDir, "SingletonLock"), { force: true });
    const competingOwnerFile = join(workDir, PROFILE_BROKER_OWNER_FILE);
    const competingMetadata = JSON.stringify({
      version: 1,
      host: hostname(),
      pid: process.pid,
      start_time: "12345",
      updated_at: new Date().toISOString(),
    });
    writeFileSync(competingOwnerFile, competingMetadata);

    vi.spyOn(BrowserController.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(BrowserController, "attachSessionPage").mockImplementation(
      async () =>
        ({
          closeOwnPagesOnly: vi.fn(async () => "closed" as const),
          ownedProcessIdentity: () => null,
        }) as unknown as BrowserController,
    );
    vi.spyOn(BrowserController.prototype, "close").mockResolvedValue("closed");
    vi.spyOn(BrowserController.prototype, "isConnected").mockReturnValue(true);

    const competingLease = acquireProfileOperationGuard(workDir);
    let leaseAttempts = 0;
    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      acquireProfileLease: (dir) => {
        leaseAttempts += 1;
        return acquireProfileOperationGuard(dir);
      },
    });
    try {
      await expect(custody.acquire({ profile: "work", background: true })).rejects.toMatchObject({
        code: "profile_busy",
      });
      await expect(custody.acquire({ profile: "work", background: true })).rejects.toMatchObject({
        code: "profile_busy",
      });
      expect(leaseAttempts).toBe(2);

      // Closing a custody that NEVER acquired the lease must NOT remove the competing owner's metadata!
      const nonOwnerCustody = new MultiProfileBrokerCustody({
        defaultProfileDir: defaultDir,
        profilesRootDir: profilesDir,
      });
      await expect(
        nonOwnerCustody.acquire({ profile: "work", background: true }),
      ).rejects.toMatchObject({ code: "profile_busy" });
      expect(await nonOwnerCustody.close()).toBe(true);
      expect(existsSync(competingOwnerFile)).toBe(true);
      expect(readFileSync(competingOwnerFile, "utf8")).toBe(competingMetadata);
    } finally {
      competingLease.release();
    }

    // Now that the competing lease is released, retrying on the SAME custody instance MUST succeed.
    const recovered = await custody.acquire({ profile: "work", background: true });
    expect(leaseAttempts).toBe(3);
    expect(recovered.profile).toBe("work");
    await custody.release(recovered.browser);
    expect(await custody.close()).toBe(true);
    expect(existsSync(competingOwnerFile)).toBe(false);
  });

  it("holds OS SQLite lock, fences stale owners, records owner metadata, and collapses symlink aliases by profileDeviceIdentity for external/Squirewright cells", async () => {
    const workDir = join(profilesDir, "sw-work");
    mkdirSync(workDir, { recursive: true });
    const aliasDir = join(root, "sw-work-symlink");
    symlinkSync(workDir, aliasDir);

    // Seed stale dead-broker metadata so we prove `fenceStaleOwner` runs before Squirewright launch.
    const ownerFile = join(workDir, PROFILE_BROKER_OWNER_FILE);
    writeFileSync(
      ownerFile,
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: 2147483640,
        start_time: "99999999",
        updated_at: new Date(0).toISOString(),
      }),
    );

    const fencedDirs: string[] = [];
    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      fenceStaleOwner: async (dir) => {
        fencedDirs.push(dir);
        return await fenceStaleProfileOwner(dir);
      },
    });

    let launchCount = 0;
    let closedDriver = false;
    let preSpawnMeta: ProfileBrokerOwnerMetadata | null = null;
    let lockHeldDuringLaunch = false;
    let recordedMarker = "";

    const handle1 = await custody.acquireExternalCell({
      profileDir: workDir,
      background: true,
      launch: async ({ profileDir, launchMarker, onSpawned, withProfileLease }) => {
        launchCount += 1;
        recordedMarker = launchMarker;
        lockHeldDuringLaunch = profileOperationIsLocked(profileDir);
        preSpawnMeta = JSON.parse(readFileSync(ownerFile, "utf8")) as ProfileBrokerOwnerMetadata;
        // Re-entering withProfileLease while cell owns the SQLite lock must succeed without deadlocking.
        expect(withProfileLease(profileDir, () => "ok")).toBe("ok");
        await onSpawned({
          host: hostname(),
          pid: 51515,
          start_time: "linux:12345",
          user_data_dir: profileDir,
          process_marker: launchMarker,
        });
        return {
          driver: { id: "sw-driver-1" },
          proxyKey: null,
          isClosed: () => closedDriver,
          close: async () => {
            closedDriver = true;
          },
        };
      },
    });

    expect(fencedDirs).toEqual([workDir]);
    expect(lockHeldDuringLaunch).toBe(true);
    expect(preSpawnMeta).not.toBeNull();
    expect(preSpawnMeta!.launch_marker).toBe(recordedMarker);
    expect(handle1.claimedInitialPage).toBe(true);

    // While active: OS SQLite lock is held, owner metadata has chrome PID + launch_marker,
    // and both canonical path and symlink alias map to the SAME active cell.
    expect(profileOperationIsLocked(workDir)).toBe(true);
    expect(profileOperationIsLocked(aliasDir)).toBe(true);
    expect(custody.hasActiveProfile(workDir)).toBe(true);
    expect(custody.hasActiveProfile(aliasDir)).toBe(true);
    expect(custody.hasActiveExternalProfile(aliasDir)).toBe(true);
    expect(custody.hasActiveLegacyProfile(workDir)).toBe(false);
    expect(custody.custodyStatus().ownsLiveBrowser).toBe(true);
    expect(custody.activeSessionCount()).toBe(1);

    const postSpawnMeta = JSON.parse(readFileSync(ownerFile, "utf8")) as ProfileBrokerOwnerMetadata;
    expect(postSpawnMeta.launch_marker).toBe(recordedMarker);
    expect(postSpawnMeta.chrome?.pid).toBe(51515);

    // Opening via the symlink alias collapses onto the SAME single Chrome cell (no second launch)
    // and enforces background/proxy compatibility via `incompatible_runtime`.
    await expect(
      custody.acquireExternalCell({
        profileDir: aliasDir,
        background: false,
        launch: async () => {
          throw new Error("should not launch on incompatible mode");
        },
      }),
    ).rejects.toMatchObject({ code: "incompatible_runtime" });

    const handle2 = await custody.acquireExternalCell({
      profileDir: aliasDir,
      launch: async () => {
        launchCount += 1;
        throw new Error("should reuse existing cell across symlink alias");
      },
    });
    expect(launchCount).toBe(1);
    expect(handle2.driver).toBe(handle1.driver);
    expect(handle2.claimedInitialPage).toBe(false);
    expect(custody.activeSessionCount()).toBe(2);

    // Cross-driver exclusion: Patchright acquire on the symlink alias is refused while Squirewright is active.
    await expect(
      custody.acquire({ profileDir: aliasDir, background: true }),
    ).rejects.toMatchObject({ code: "incompatible_runtime" });

    // Competing broker cannot acquire the same profile while Squirewright holds the OS SQLite lock,
    // and failing to acquire must NOT remove our owner metadata.
    const competingCustody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
    });
    await expect(
      competingCustody.acquireExternalCell({
        profileDir: workDir,
        launch: async () => {
          throw new Error("competing broker should not spawn");
        },
      }),
    ).rejects.toMatchObject({ code: "profile_busy" });
    expect(await competingCustody.close()).toBe(true);
    expect(existsSync(ownerFile)).toBe(true);
    expect(profileOperationIsLocked(workDir)).toBe(true);

    // Releasing the first session closes only its shared tabs; Chrome and the SQLite lock stay held.
    let sharedReleaseHookCalled = false;
    await handle2.release(async () => {
      sharedReleaseHookCalled = true;
    });
    expect(sharedReleaseHookCalled).toBe(true);
    expect(closedDriver).toBe(false);
    expect(profileOperationIsLocked(workDir)).toBe(true);
    expect(custody.activeSessionCount()).toBe(1);

    // Releasing the last session shuts down Chrome, removes owner metadata, and releases the SQLite lock.
    await handle1.release();
    expect(closedDriver).toBe(true);
    expect(profileOperationIsLocked(workDir)).toBe(false);
    expect(existsSync(ownerFile)).toBe(false);
    expect(custody.hasActiveProfile(workDir)).toBe(false);
    expect(custody.activeSessionCount()).toBe(0);
    expect(await custody.close()).toBe(true);
  });

  it("tears down Chrome when post-spawn onChromeSpawned fails, rejects unproven close timeout, and retains SQLite lock + owner metadata until OS process exit is confirmed", async () => {
    const workDir = join(profilesDir, "sw-post-spawn-fail");
    mkdirSync(workDir, { recursive: true });

    // 1. Real child via launchSquirewrightChrome: when onChromeSpawned throws,
    //    the spawned child MUST be terminated via teardown (never left running).
    const fakePipeChrome = join(root, "fake-pipe-chrome.sh");
    writeFileSync(
      fakePipeChrome,
      `#!/bin/sh\nexec "${process.execPath}" -e '
const fs = require("node:fs");
const r = fs.createReadStream(null, { fd: 3 });
const w = fs.createWriteStream(null, { fd: 4 });
let buf = "";
r.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (;;) {
    const idx = buf.indexOf("\\0");
    if (idx < 0) break;
    const msg = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (msg.method === "Browser.getVersion") {
      w.write(JSON.stringify({ id: msg.id, result: { product: "FakeChrome/1.0" } }) + "\\0");
    } else if (msg.method === "Browser.close") {
      w.write(JSON.stringify({ id: msg.id, result: {} }) + "\\0");
    }
  }
});
setInterval(() => {}, 1000);
' -- "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(fakePipeChrome, 0o755);

    let failedSpawnPid: number | null = null;
    await expect(
      launchSquirewrightChrome({
        executablePath: fakePipeChrome,
        profileDir: workDir,
        launchMarker: "marker-post-spawn-fail",
        onChromeSpawned: async (identity) => {
          failedSpawnPid = identity.pid;
          throw new Error("forced_post_spawn_metadata_failure");
        },
        gracefulQuitTimeoutMs: 250,
        forceKillTimeoutMs: 250,
      }),
    ).rejects.toThrow(/forced_post_spawn_metadata_failure/);
    expect(failedSpawnPid).not.toBeNull();
    expect(isPidAlive(failedSpawnPid!)).toBe(false);

    // 2. Shutdown timeout without OS exit: close() MUST reject with `squirewright_close_unproven`
    //    and `isProcessExited()` MUST remain false even though the CDP client closed.
    const launched = await launchSquirewrightChrome({
      executablePath: fakePipeChrome,
      profileDir: workDir,
      launchMarker: "marker-close-unproven",
      gracefulQuitTimeoutMs: 50,
      forceKillTimeoutMs: 50,
    });
    const spawnedChild = launched.process!;
    const origKill = spawnedChild.kill.bind(spawnedChild);
    spawnedChild.kill = (() => true) as typeof spawnedChild.kill;
    try {
      await expect(launched.close()).rejects.toThrow(/squirewright_close_unproven/);
      expect(launched.client.isClosed).toBe(true);
      expect(launched.isProcessExited()).toBe(false);
    } finally {
      spawnedChild.kill = origKill;
      origKill("SIGKILL");
      await new Promise<void>((resolve) => {
        if (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) {
          resolve();
          return;
        }
        spawnedChild.once("exit", () => resolve());
      });
    }
    expect(launched.isProcessExited()).toBe(true);

    // 3. MultiProfileBrokerCustody: if a spawned OS process survives a failed launch
    //    (e.g. launcher threw without killing it) OR survives close(), custody MUST
    //    retain the OS SQLite lock and `.trusty-squire-broker-owner.json` until OS exit!
    const survivorDir = join(profilesDir, "sw-survivor");
    mkdirSync(survivorDir, { recursive: true });
    const survivorOwnerFile = join(survivorDir, PROFILE_BROKER_OWNER_FILE);
    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
    });

    let survivorChild: ReturnType<typeof spawn> | null = null;
    let survivorMarker = "";
    try {
      await expect(
        custody.acquireExternalCell({
          profileDir: survivorDir,
          background: true,
          launch: async ({ profileDir, launchMarker, onSpawned }) => {
            survivorMarker = launchMarker;
            survivorChild = spawn(
              process.execPath,
              [
                "-e",
                "setInterval(() => {}, 1000);",
                "--",
                `--user-data-dir=${profileDir}`,
                `${OPERATOR_BROWSER_MARKER_FLAG}${launchMarker}`,
              ],
              { stdio: "ignore" },
            );
            let id = profileProcessIdentity(survivorChild.pid!, profileDir);
            for (let i = 0; i < 50 && id === null; i += 1) {
              await new Promise((r) => setTimeout(r, 10));
              id = profileProcessIdentity(survivorChild.pid!, profileDir);
            }
            expect(id).not.toBeNull();
            await onSpawned({ ...id!, process_marker: launchMarker });
            throw new Error("simulated_post_spawn_crash_with_live_child");
          },
        }),
      ).rejects.toThrow("simulated_post_spawn_crash_with_live_child");

      // Child is still alive -> lock and recovery metadata MUST stay held and reopen refused!
      expect(isPidAlive(survivorChild!.pid!)).toBe(true);
      expect(profileOperationIsLocked(survivorDir)).toBe(true);
      expect(existsSync(survivorOwnerFile)).toBe(true);
      const retainedMeta = JSON.parse(
        readFileSync(survivorOwnerFile, "utf8"),
      ) as ProfileBrokerOwnerMetadata;
      expect(retainedMeta.launch_marker).toBe(survivorMarker);
      expect(retainedMeta.chrome?.pid).toBe(survivorChild!.pid);
      expect(await custody.close()).toBe(false);
      await expect(
        custody.acquireExternalCell({
          profileDir: survivorDir,
          launch: async () => {
            throw new Error("must not relaunch over live unproven process");
          },
        }),
      ).rejects.toMatchObject({ code: "cleanup_unknown" });
      await expect(
        custody.acquire({ profileDir: survivorDir, background: true }),
      ).rejects.toMatchObject({ code: "cleanup_unknown" });
    } finally {
      const proc = survivorChild as ReturnType<typeof spawn> | null;
      if (proc !== null) {
        proc.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            resolve();
            return;
          }
          proc.once("exit", () => resolve());
        });
      }
    }

    // Once the OS process actually exits, custody.close() confirms exit and releases the lock!
    expect(await custody.close()).toBe(true);
    expect(profileOperationIsLocked(survivorDir)).toBe(false);
    expect(existsSync(survivorOwnerFile)).toBe(false);

    // 4. Handshake + shutdown timeout WITHOUT any recorded Chrome identity (nor
    //    cmdline/environ marker or SingletonLock): custody MUST still preserve the
    //    SQLite lock and owner metadata via the immediate `onProcessSpawned` handle
    //    until the OS process actually exits!
    const noIdDir = join(profilesDir, "sw-no-id-timeout");
    mkdirSync(noIdDir, { recursive: true });
    const noIdOwnerFile = join(noIdDir, PROFILE_BROKER_OWNER_FILE);
    const silentNoIdChrome = join(root, "silent-no-id-chrome.sh");
    writeFileSync(
      silentNoIdChrome,
      `#!/bin/sh\nexec env -u TRUSTY_SQUIRE_OPERATOR_BROWSER_MARKER "${process.execPath}" -e "setInterval(() => {}, 1000);"\n`,
      { mode: 0o755 },
    );
    chmodSync(silentNoIdChrome, 0o755);

    const noIdCustody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
    });
    const spawnedChildren: ChildProcess[] = [];
    const origProtoKill = ChildProcess.prototype.kill;
    const killSpy = vi
      .spyOn(ChildProcess.prototype, "kill")
      .mockImplementation(function (this: ChildProcess) {
        if (!spawnedChildren.includes(this)) spawnedChildren.push(this);
        return true;
      });
    try {
      await expect(
        noIdCustody.acquireExternalCell({
          profileDir: noIdDir,
          background: true,
          launch: async ({ profileDir, launchMarker, onProcessSpawned }) => {
            const launchedNoId = await launchSquirewrightChrome({
              executablePath: silentNoIdChrome,
              profileDir,
              launchMarker,
              launchTimeoutMs: 120,
              gracefulQuitTimeoutMs: 40,
              forceKillTimeoutMs: 40,
              // Deliberately omit `onChromeSpawned` to simulate a handshake +
              // shutdown timeout occurring before Chrome identity can be recorded.
              onProcessSpawned,
            });
            return {
              driver: launchedNoId,
              proxyKey: null,
              isClosed: () => launchedNoId.client.isClosed,
              isProcessExited: () => launchedNoId.isProcessExited(),
              close: () => launchedNoId.close(),
            };
          },
        }),
      ).rejects.toThrow(/squirewright_close_unproven/);

      expect(spawnedChildren.length).toBeGreaterThanOrEqual(1);
      const liveNoIdChild = spawnedChildren[0]!;
      expect(isPidAlive(liveNoIdChild.pid!)).toBe(true);
      expect(profileOperationIsLocked(noIdDir)).toBe(true);
      expect(existsSync(noIdOwnerFile)).toBe(true);
      const noIdMeta = JSON.parse(
        readFileSync(noIdOwnerFile, "utf8"),
      ) as ProfileBrokerOwnerMetadata;
      expect(noIdMeta.chrome).toBeUndefined();
      expect(noIdMeta.launch_marker).toBeTruthy();
      expect(findMarkedProfileProcesses(noIdDir, noIdMeta.launch_marker!)).toEqual([]);
      expect(await noIdCustody.close()).toBe(false);
      await expect(
        noIdCustody.acquireExternalCell({
          profileDir: noIdDir,
          launch: async () => {
            throw new Error("must not reopen over live unexited process");
          },
        }),
      ).rejects.toMatchObject({ code: "cleanup_unknown" });
    } finally {
      killSpy.mockRestore();
      for (const proc of spawnedChildren) {
        if (proc.exitCode === null && proc.signalCode === null) {
          origProtoKill.call(proc, "SIGKILL");
          await new Promise<void>((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) {
              resolve();
              return;
            }
            proc.once("exit", () => resolve());
          });
        }
      }
    }

    expect(await noIdCustody.close()).toBe(true);
    expect(profileOperationIsLocked(noIdDir)).toBe(false);
    expect(existsSync(noIdOwnerFile)).toBe(false);
  });

  it("never hands a disconnected Squirewright driver to a new session while Chrome is still alive, draining cleanly or retaining the lock if exit is unproven", async () => {
    const dirA = join(profilesDir, "sw-disconnect-drain");
    mkdirSync(dirA, { recursive: true });
    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
    });

    // 1. Disconnected CDP pipe while Chrome process is still alive (drainable):
    //    next compatible open MUST NOT reuse driver 1 — it drains driver 1's process
    //    and launches a fresh driver 2.
    let launchCount = 0;
    let driver1TransportClosed = false;
    let driver1ProcessExited = false;
    let driver1CloseCalls = 0;
    let driver2Closed = false;

    const h1 = await custody.acquireExternalCell({
      profileDir: dirA,
      background: true,
      launch: async () => {
        launchCount += 1;
        return {
          driver: { id: "driver-1" },
          proxyKey: null,
          isClosed: () => driver1TransportClosed,
          isProcessExited: () => driver1ProcessExited,
          close: async () => {
            driver1CloseCalls += 1;
            driver1TransportClosed = true;
            driver1ProcessExited = true;
          },
        };
      },
    });
    expect(h1.driver).toEqual({ id: "driver-1" });
    expect(profileOperationIsLocked(dirA)).toBe(true);

    // Pipe dies while OS process is still alive!
    driver1TransportClosed = true;
    expect(driver1ProcessExited).toBe(false);
    expect(custody.hasActiveExternalProfile(dirA)).toBe(true);

    const h2 = await custody.acquireExternalCell({
      profileDir: dirA,
      background: true,
      launch: async () => {
        launchCount += 1;
        return {
          driver: { id: "driver-2" },
          proxyKey: null,
          isClosed: () => driver2Closed,
          isProcessExited: () => driver2Closed,
          close: async () => {
            driver2Closed = true;
          },
        };
      },
    });
    expect(launchCount).toBe(2);
    expect(driver1CloseCalls).toBe(1);
    expect(driver1ProcessExited).toBe(true);
    expect(h2.driver).toEqual({ id: "driver-2" });
    expect(h2.driver).not.toBe(h1.driver);

    await h1.release(); // Stale release from replaced cell is a safe no-op.
    expect(driver2Closed).toBe(false);
    await h2.release();
    expect(driver2Closed).toBe(true);
    expect(profileOperationIsLocked(dirA)).toBe(false);

    // 2. Disconnected CDP pipe while Chrome refuses to exit (unproven drain):
    //    next compatible open MUST NOT reuse the dead driver, rejects with
    //    `cleanup_unknown`, and keeps the SQLite lock + owner metadata until exit!
    const dirB = join(profilesDir, "sw-disconnect-unproven");
    mkdirSync(dirB, { recursive: true });
    const ownerFileB = join(dirB, PROFILE_BROKER_OWNER_FILE);
    let bTransportClosed = false;
    let bProcessExited = false;
    let bCanExit = false;

    const hb1 = await custody.acquireExternalCell({
      profileDir: dirB,
      background: true,
      launch: async () => ({
        driver: { id: "driver-b-dead-pipe" },
        proxyKey: null,
        isClosed: () => bTransportClosed,
        isProcessExited: () => bProcessExited,
        close: async () => {
          bTransportClosed = true;
          if (!bCanExit) {
            throw new Error("squirewright_close_unproven");
          }
          bProcessExited = true;
        },
      }),
    });
    bTransportClosed = true;
    await expect(
      custody.acquireExternalCell({
        profileDir: dirB,
        background: true,
        launch: async () => {
          throw new Error("must not launch while unproven process is alive");
        },
      }),
    ).rejects.toMatchObject({ code: "cleanup_unknown" });
    expect(profileOperationIsLocked(dirB)).toBe(true);
    expect(existsSync(ownerFileB)).toBe(true);
    await hb1.release();
    expect(profileOperationIsLocked(dirB)).toBe(true);
    expect(existsSync(ownerFileB)).toBe(true);
    expect(await custody.close()).toBe(false);

    // Once the stuck process can exit, custody.close() confirms exit and releases the lock!
    bCanExit = true;
    expect(await custody.close()).toBe(true);
    expect(profileOperationIsLocked(dirB)).toBe(false);
    expect(existsSync(ownerFileB)).toBe(false);
  });

  it("reserves profile custody before async Patchright account binding so concurrent Squirewright open cannot race in, and releases reservation on failure", async () => {
    const raceDir = join(profilesDir, "cross-driver-race");
    mkdirSync(raceDir, { recursive: true });

    let releaseBindAccount!: () => void;
    let rejectBindAccount!: (err: Error) => void;
    let enteredBindAccount!: () => void;
    const bindEntered = (): Promise<void> =>
      new Promise<void>((resolve) => {
        enteredBindAccount = resolve;
      });

    vi.spyOn(BrowserController.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(BrowserController, "attachSessionPage").mockImplementation(
      async () =>
        ({
          closeOwnPagesOnly: vi.fn(async () => "closed" as const),
          ownedProcessIdentity: () => null,
        }) as unknown as BrowserController,
    );
    vi.spyOn(BrowserController.prototype, "close").mockResolvedValue("closed");
    vi.spyOn(BrowserController.prototype, "isConnected").mockReturnValue(true);

    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      createRuntime: () => {
        const runtime = new BrokerRuntime();
        vi.spyOn(
          runtime as unknown as { bindAccount: (dir: string, acct: string) => Promise<void> },
          "bindAccount",
        ).mockImplementation(async () => {
          enteredBindAccount();
          await new Promise<void>((resolve, reject) => {
            releaseBindAccount = resolve;
            rejectBindAccount = reject;
          });
        });
        return runtime;
      },
    });

    // 1. Start Patchright open and pause it inside async `bindAccount`.
    const paused1 = bindEntered();
    const patchrightOpen = custody.acquire(
      { profile: "cross-driver-race", background: true },
      "acct-alpha",
    );
    await paused1;

    // While Patchright is paused inside account binding, Squirewright MUST be refused
    // immediately with `incompatible_runtime` and never reach launch.
    let swLaunchCalls = 0;
    await expect(
      custody.acquireExternalCell({
        profileDir: raceDir,
        background: true,
        launch: async () => {
          swLaunchCalls += 1;
          throw new Error("Squirewright must not launch while Patchright holds reservation");
        },
      }),
    ).rejects.toMatchObject({ code: "incompatible_runtime" });
    expect(swLaunchCalls).toBe(0);
    expect(custody.hasActiveLegacyProfile(raceDir)).toBe(true);
    expect(await custody.close()).toBe(false);

    // Resume Patchright -> succeeds cleanly, then release and close Patchright browser.
    releaseBindAccount();
    const acquired = await patchrightOpen;
    await custody.release(acquired.browser);
    expect(await custody.close()).toBe(true);

    // 2. Reservation release on failure: when Patchright fails during `bindAccount`,
    //    the reservation MUST clear so a subsequent Squirewright open succeeds cleanly.
    const custody2 = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      createRuntime: () => {
        const runtime = new BrokerRuntime();
        vi.spyOn(
          runtime as unknown as { bindAccount: (dir: string, acct: string) => Promise<void> },
          "bindAccount",
        ).mockImplementation(async () => {
          enteredBindAccount();
          await new Promise<void>((resolve, reject) => {
            releaseBindAccount = resolve;
            rejectBindAccount = reject;
          });
        });
        return runtime;
      },
    });

    const paused2 = bindEntered();
    const failingPatchright = custody2.acquire(
      { profile: "cross-driver-race", background: true },
      "acct-beta",
    );
    await paused2;
    rejectBindAccount(new BrokerRefusal("account_mismatch", "simulated bindAccount refusal"));
    await expect(failingPatchright).rejects.toMatchObject({ code: "account_mismatch" });

    // Reservation released -> Squirewright open now succeeds cleanly!
    let closedSw = false;
    const swHandle = await custody2.acquireExternalCell({
      profileDir: raceDir,
      background: true,
      launch: async () => ({
        driver: { id: "sw-after-patchright-failure" },
        proxyKey: null,
        isClosed: () => closedSw,
        close: async () => {
          closedSw = true;
        },
      }),
    });
    expect(swHandle.driver).toEqual({ id: "sw-after-patchright-failure" });
    await swHandle.release();
    expect(await custody2.close()).toBe(true);
  });

  it("waits for proven orphan Chrome exit (escalating SIGINT -> SIGKILL) and refuses reopen if orphan never exits", async () => {
    const workDir = join(profilesDir, "crash-recovery");
    mkdirSync(workDir, { recursive: true });
    const writeDeadBrokerMeta = (): void => {
      writeFileSync(
        join(workDir, PROFILE_BROKER_OWNER_FILE),
        JSON.stringify({
          version: 1,
          host: hostname(),
          pid: 2147483640,
          start_time: "99999999",
          chrome: {
            host: hostname(),
            pid: 424242,
            start_time: "77777777",
            user_data_dir: workDir,
          },
          updated_at: new Date().toISOString(),
        }),
      );
    };

    // Case 1: Orphaned Chrome ignores SIGINT, exits after SIGKILL -> proven exit, metadata removed.
    writeDeadBrokerMeta();
    const signalsSent: NodeJS.Signals[] = [];
    let chromeAlive = true;
    const fenced = await fenceStaleProfileOwner(workDir, {
      readStartTime: () => ({ state: "missing" }),
      identityState: () => (chromeAlive ? "matching" : "stale"),
      readLockHolder: () =>
        chromeAlive ? { host: hostname(), pid: 424242, stale: false } : null,
      kill: (_pid, sig) => {
        signalsSent.push(sig);
        if (sig === "SIGKILL") chromeAlive = false;
      },
      gracefulExitTimeoutMs: 25,
      forceExitTimeoutMs: 50,
      pollIntervalMs: 5,
    });
    expect(signalsSent).toEqual(["SIGINT", "SIGKILL"]);
    expect(fenced.signalledOrphanChrome).toBe(true);
    expect(fenced.fencedStaleMetadata).toBe(true);
    expect(existsSync(join(workDir, PROFILE_BROKER_OWNER_FILE))).toBe(false);

    // Case 2: Orphaned Chrome refuses to exit even after SIGKILL -> fail closed with profile_busy and retain metadata.
    writeDeadBrokerMeta();
    const stuckSignals: NodeJS.Signals[] = [];
    await expect(
      fenceStaleProfileOwner(workDir, {
        readStartTime: () => ({ state: "missing" }),
        identityState: () => "matching",
        readLockHolder: () => ({ host: hostname(), pid: 424242, stale: false }),
        kill: (_pid, sig) => {
          stuckSignals.push(sig);
        },
        gracefulExitTimeoutMs: 15,
        forceExitTimeoutMs: 15,
        pollIntervalMs: 5,
      }),
    ).rejects.toMatchObject({ code: "profile_busy" });
    expect(stuckSignals).toEqual(["SIGINT", "SIGKILL"]);
    expect(existsSync(join(workDir, PROFILE_BROKER_OWNER_FILE))).toBe(true);
  });

  it("never reuses a warm legacy headed Chrome for a background REPL open (refuses while active, recycles when idle)", async () => {
    const startedModes: Array<boolean | undefined> = [];
    const closeSpy = vi.spyOn(BrowserController.prototype, "close").mockResolvedValue("closed");
    vi.spyOn(BrowserController.prototype, "isConnected").mockReturnValue(true);
    vi.spyOn(BrowserController.prototype, "start").mockImplementation(async function (
      this: BrowserController,
    ) {
      startedModes.push(
        (this as unknown as { processOwner?: { backgroundLaunch?: boolean } }).processOwner
          ?.backgroundLaunch,
      );
    });
    const attachSpy = vi
      .spyOn(BrowserController, "attachSessionPage")
      .mockImplementation(
        async () =>
          ({
            closeOwnPagesOnly: vi.fn(async () => "closed" as const),
            ownedProcessIdentity: () => null,
          }) as unknown as BrowserController,
      );

    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      preAcquiredProfiles: [defaultDir],
    });

    // 1. Legacy headed open (`background` omitted -> headed).
    const headed = await custody.acquire({ profileDir: defaultDir });
    expect(startedModes).toEqual([false]);
    expect(attachSpy).toHaveBeenCalledTimes(1);

    // 2. While headed session is live, a background REPL open MUST NOT attach a tab to headed Chrome.
    await expect(
      custody.acquire({ profileDir: defaultDir, background: true }),
    ).rejects.toMatchObject({ code: "incompatible_runtime" });
    expect(attachSpy).toHaveBeenCalledTimes(1);

    // 3. After legacy headed session closes, background REPL open recycles headed Chrome into background mode.
    await custody.release(headed.browser);
    const bg = await custody.acquire({ profileDir: defaultDir, background: true });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(startedModes).toEqual([false, true]);
    expect(attachSpy).toHaveBeenCalledTimes(2);

    // 4. While background Chrome is live, an omitted-background open (legacy client or connect ceremony)
    //    shares the live background Chrome instead of hitting `incompatible_runtime`.
    const sharedLegacy = await custody.acquire({ profileDir: defaultDir });
    expect(attachSpy).toHaveBeenCalledTimes(3);
    expect(startedModes).toEqual([false, true]);

    await custody.release(sharedLegacy.browser);
    await custody.release(bg.browser);
    expect(await custody.close()).toBe(true);
  });

  it("routes ephemeral idle reaping through broker teardown, fencing new RPCs and commands BEFORE delayed browser close completes", async () => {
    const mockPage = {
      isClosed: () => false,
      url: () => "https://shop.example/",
      mainFrame: () => ({}),
      frames: () => [],
      context: () => ({ pages: () => [mockPage] }),
    };
    let closeCount = 0;
    let notifyFirstCloseStarted!: () => void;
    const firstCloseStarted = new Promise<void>((r) => {
      notifyFirstCloseStarted = r;
    });
    let releaseFirstClose!: () => void;
    const firstCloseGate = new Promise<void>((r) => {
      releaseFirstClose = r;
    });

    vi.spyOn(BrowserController.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(BrowserController.prototype, "close").mockResolvedValue("closed");
    vi.spyOn(BrowserController.prototype, "isConnected").mockReturnValue(true);
    vi.spyOn(BrowserController, "attachEphemeralContext").mockImplementation(
      async () => {
        const myIndex = (closeCount += 1);
        return {
          page: mockPage,
          isConnected: () => true,
          brokerTargetId: async () => `target_eph_${myIndex}`,
          currentUrl: () => "https://shop.example/",
          goto: async () => undefined,
          navigate: async () => undefined,
          nativeDialogs: {
            blocked: false,
            subscribe: () => () => undefined,
            timeoutNotices: () => [],
          },
          dismissConsentBanner: async () => null,
          maskOperatorOutput: <T,>(v: T) => v,
          listOpaquePages: async () => [
            {
              handle: {
                contextId: asOpaqueContextId(`ctx_eph_${myIndex}`),
                pageId: asOpaquePageId(`page_eph_${myIndex}`),
                docGen: asDocumentGeneration(1),
              },
              url: "https://shop.example/",
              origin: "https://shop.example",
            },
          ],
          currentOpaquePage: async () => ({
            handle: {
              contextId: asOpaqueContextId(`ctx_eph_${myIndex}`),
              pageId: asOpaquePageId(`page_eph_${myIndex}`),
              docGen: asDocumentGeneration(1),
            },
            url: "https://shop.example/",
            origin: "https://shop.example",
          }),
          closeOwnPagesOnly: vi.fn(async () => {
            if (myIndex === 1) {
              notifyFirstCloseStarted();
              await firstCloseGate;
            }
            return "closed" as const;
          }),
          ownedProcessIdentity: () => null,
        } as unknown as BrowserController;
      },
    );

    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
      preAcquiredProfiles: [defaultDir],
    });
    installBrokerBrowserCustody(custody);
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.m2.test",
      profilesRootDir: profilesDir,
    });
    const principal = { agentId: "agent_reap", clientId: "client_reap" };
    try {
      const opened = await broker.open(
        principal,
        {
          serviceUrl: "https://shop.example/",
          initialObservation: "drive",
          ephemeral: true,
          ephemeralIdleTtlMs: 30,
          background: true,
        },
        "req_open_1",
      );
      expect(opened.sessionId).toBeTruthy();
      expect(broker.authority.inventory().sessions).toBe(1);

      // Wait until the deliberately delayed browser close has started (still pending!).
      await firstCloseStarted;

      // WHILE browser close is STILL pending, both new RPCs AND commands MUST already be fenced!
      await expect(
        broker.rpc(
          principal,
          { rpcVersion: 1, sessionId: opened.sessionId!, method: "browser.pages", params: {} },
          "req_rpc_during_close",
        ),
      ).rejects.toMatchObject({ code: "stale_lease" });
      await expect(
        broker.command(
          principal,
          {
            sessionId: opened.sessionId!,
            name: "operate_observe",
            args: { session_id: opened.sessionId! },
          },
          "req_cmd_during_close",
        ),
      ).rejects.toMatchObject({ code: "stale_lease" });

      // Release the delayed browser close -> actor slot finishes retiring cleanly.
      releaseFirstClose();
      const deadline = Date.now() + 2_000;
      while (broker.authority.inventory().sessions > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(broker.authority.inventory().sessions).toBe(0);

      // Another session can immediately open and use the released slot.
      const opened2 = await broker.open(
        principal,
        {
          serviceUrl: "https://shop.example/",
          initialObservation: "drive",
          ephemeral: true,
          ephemeralIdleTtlMs: 5_000,
          background: true,
        },
        "req_open_2",
      );
      expect(opened2.sessionId).toBeTruthy();
      expect(opened2.sessionId).not.toBe(opened.sessionId);
      expect(broker.authority.inventory().sessions).toBe(1);
    } finally {
      releaseFirstClose();
      await broker.shutdown();
      await custody.close();
      resetBrokerBrowserCustodyForTest(undefined);
    }
  });

  it("rejects overflow and non-positive ephemeral idle TTLs in openSchema, newContext, and EphemeralIdleReaper", async () => {
    const reaper = new EphemeralIdleReaper();
    for (const badTtl of [0, -1, 2_147_483_648, MAX_EPHEMERAL_IDLE_TTL_MS + 1, Number.MAX_SAFE_INTEGER]) {
      expect(() =>
        reaper.register(`bad_${badTtl}`, { idleTtlMs: badTtl, onReap: async () => undefined }),
      ).toThrow(/Ephemeral idle TTL/);
    }

    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.m2.test" });
    const principal = { agentId: "agent_ttl", clientId: "client_ttl" };
    try {
      for (const badTtl of [0, -10, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
        await expect(
          broker.open(
            principal,
            {
              serviceUrl: "https://shop.example/",
              ephemeral: true,
              ephemeralIdleTtlMs: badTtl,
            },
            `req_bad_ttl_${badTtl}`,
          ),
        ).rejects.toThrow();
      }
    } finally {
      await broker.shutdown();
    }

    const authority = new BrokerAuthority();
    const sid = await authority.open(principal, async () => ({
      targetId: "t_ttl",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId: sid,
      principal,
      driver: {
        listPages: async () => [],
        currentPage: async () => {
          throw new Error("none");
        },
        newPage: async () => {
          throw new Error("none");
        },
        closePage: async () => undefined,
        newContext: async () => {
          throw new Error("should not reach driver");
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
        observe: async () => ({}) as never,
      },
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => null,
        resolveCardSecret: async () => null,
      },
    });
    for (const badTtl of [0, -5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      const res = await bridge.dispatch(`c_bad_${badTtl}`, "browser.newContext", {
        ephemeral: true,
        idleTtlMs: badTtl,
      });
      expect(res.ok).toBe(false);
    }
    bridge.close("done");
  });

  it("persists launch_marker atomically BEFORE Chrome starts and records spawned Chrome identity BEFORE start() completes", async () => {
    const workDir = join(profilesDir, "early-meta");
    let markerSeenBeforeStart: string | undefined;
    let chromeSeenDuringStart: ProfileBrokerOwnerMetadata["chrome"] | undefined;
    const spawnedIdentity = {
      host: hostname(),
      pid: 515151,
      start_time: "888888",
      user_data_dir: workDir,
    };

    vi.spyOn(BrowserController.prototype, "start").mockImplementation(async function (
      this: BrowserController,
    ) {
      // At the very start of `start()` (before Chrome finishes launching), launch_marker MUST already be persisted!
      const preMeta = JSON.parse(
        readFileSync(join(workDir, PROFILE_BROKER_OWNER_FILE), "utf8"),
      ) as ProfileBrokerOwnerMetadata;
      markerSeenBeforeStart = preMeta.launch_marker;

      // Simulate `onChromeSpawned` firing right after `spawn()` BEFORE `start()` resolves!
      const owner = (
        this as unknown as {
          processOwner: {
            onChromeSpawned: ((id: typeof spawnedIdentity) => Promise<void> | void) | null;
          };
        }
      ).processOwner;
      await owner.onChromeSpawned?.({
        ...spawnedIdentity,
        ...(markerSeenBeforeStart !== undefined ? { process_marker: markerSeenBeforeStart } : {}),
      });
      const midMeta = JSON.parse(
        readFileSync(join(workDir, PROFILE_BROKER_OWNER_FILE), "utf8"),
      ) as ProfileBrokerOwnerMetadata;
      chromeSeenDuringStart = midMeta.chrome;
    });
    vi.spyOn(BrowserController, "attachSessionPage").mockImplementation(
      async () =>
        ({
          closeOwnPagesOnly: vi.fn(async () => "closed" as const),
          ownedProcessIdentity: () => spawnedIdentity,
        }) as unknown as BrowserController,
    );
    vi.spyOn(BrowserController.prototype, "close").mockResolvedValue("closed");
    vi.spyOn(BrowserController.prototype, "isConnected").mockReturnValue(true);

    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesDir,
    });
    const acquired = await custody.acquire({ profile: "early-meta", background: true });
    expect(typeof markerSeenBeforeStart).toBe("string");
    expect(markerSeenBeforeStart!.length).toBeGreaterThan(0);
    expect(chromeSeenDuringStart?.pid).toBe(515151);

    await custody.release(acquired.browser);
    expect(await custody.close()).toBe(true);
  });

  it("identifies startup-crash Chrome survivors via launch_marker on macOS (darwin) and Windows (win32) with whole-argument and value-only quoting while ignoring unmarked foreign Chrome", async () => {
    const marker = "m2-marker-uuid-1234";

    // Windows command-line parser handles whole-argument quoting, value-only quoting,
    // spaces in paths, and trailing escaped backslashes before quotes.
    expect(
      parseWindowsCommandLine(
        `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Users\\Alice Smith\\.trusty-squire\\profiles\\work" "${OPERATOR_BROWSER_MARKER_FLAG}${marker}" --headless=new`,
      ),
    ).toEqual([
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "--user-data-dir=C:\\Users\\Alice Smith\\.trusty-squire\\profiles\\work",
      `${OPERATOR_BROWSER_MARKER_FLAG}${marker}`,
      "--headless=new",
    ]);
    expect(
      parseWindowsCommandLine(
        `"C:\\Program Files\\Chrome\\chrome.exe" --user-data-dir="C:\\Users\\Alice Smith\\work\\\\" ${OPERATOR_BROWSER_MARKER_FLAG}${marker}`,
      ),
    ).toEqual([
      "C:\\Program Files\\Chrome\\chrome.exe",
      "--user-data-dir=C:\\Users\\Alice Smith\\work\\",
      `${OPERATOR_BROWSER_MARKER_FLAG}${marker}`,
    ]);

    // macOS (`darwin`): single `ps -o lstart=,args=` / `-axo pid=,lstart=,args=` snapshot
    // binds pid, start_time, profile path, and launch_marker to one process instance.
    const darwinProfile = join(profilesDir, "mac-profile");
    mkdirSync(darwinProfile, { recursive: true });
    const darwinLstart4101 = "Thu Dec 10 17:45:12 2026";
    const darwinLstart4102 = "Thu Dec 10 17:46:00 2026";
    let darwin4101Alive = true;
    const darwinExec = (_cmd: string, args: readonly string[]): string => {
      if (args.includes("-axo")) {
        const lines = [
          ...(darwin4101Alive
            ? [
                `  4101 ${darwinLstart4101} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${darwinProfile} ${OPERATOR_BROWSER_MARKER_FLAG}${marker} --headless=new about:blank`,
              ]
            : []),
          `  4102 ${darwinLstart4102} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${darwinProfile} about:blank`,
        ];
        return lines.join("\n");
      }
      if (args.includes("4101")) {
        return darwin4101Alive
          ? `${darwinLstart4101} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${darwinProfile} ${OPERATOR_BROWSER_MARKER_FLAG}${marker} --headless=new about:blank`
          : "";
      }
      if (args.includes("4102")) {
        return `${darwinLstart4102} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${darwinProfile} about:blank`;
      }
      return "";
    };
    const darwinReadStartTime = vi.fn(() => {
      throw new Error("darwin snapshot discovery must not invoke a separate readStartTime()");
    });
    const darwinDeps = {
      platform: "darwin" as const,
      exec: darwinExec,
      readStartTime: darwinReadStartTime,
      existsState: (pid: number) =>
        pid === 4101 && !darwin4101Alive
          ? { state: "missing" as const }
          : { state: "unknown" as const },
    };
    expect(processHasOperatorMarker(4101, marker, darwinDeps)).toBe("matching");
    expect(processHasOperatorMarker(4102, marker, darwinDeps)).toBe("stale");
    expect(processProfileState(4101, darwinProfile, darwinDeps)).toBe("matching");
    const darwinFound = findMarkedProfileProcesses(darwinProfile, marker, darwinDeps);
    expect(darwinReadStartTime).not.toHaveBeenCalled();
    expect(darwinFound).toHaveLength(1);
    expect(darwinFound[0]).toMatchObject({
      pid: 4101,
      start_time: `darwin:${darwinLstart4101}`,
      process_marker: marker,
    });

    // Windows (`win32`): `Get-CimInstance Win32_Process` single-object output with spaces in profile path,
    // covering BOTH whole-argument quoting (`"--user-data-dir=C:\Users\Alice Smith\..."`)
    // AND value-only quoting (`--user-data-dir="C:\Users\Alice Smith\..."`).
    const winProfile = "C:\\Users\\Alice Smith\\.trusty-squire\\profiles\\work";
    const winTs5201 = "2026-12-10T17:45:12.1234567Z";
    const winTs5202 = "2026-12-10T17:45:13.0000000Z";
    const winTs5203 = "2026-12-10T17:45:14.0000000Z";
    const winCmdWholeQuoted = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${winProfile}" "${OPERATOR_BROWSER_MARKER_FLAG}${marker}" --headless=new about:blank`;
    const winCmdValueQuoted = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="${winProfile}" ${OPERATOR_BROWSER_MARKER_FLAG}${marker} --headless=new about:blank`;
    const winCmdForeign = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${winProfile}" about:blank`;
    const winPsAll = [
      `5201\t${winTs5201}\t${winCmdWholeQuoted}`,
      `5202\t${winTs5202}\t${winCmdValueQuoted}`,
      `5203\t${winTs5203}\t${winCmdForeign}`,
    ].join("\r\n");
    const winExec = (_cmd: string, args: readonly string[]): string => {
      const script = args[args.length - 1] ?? "";
      if (script.includes("ProcessId = 5201")) return `${winTs5201}\t${winCmdWholeQuoted}`;
      if (script.includes("ProcessId = 5202")) return `${winTs5202}\t${winCmdValueQuoted}`;
      if (script.includes("ProcessId = 5203")) return `${winTs5203}\t${winCmdForeign}`;
      return winPsAll;
    };
    const winReadStartTime = vi.fn(() => {
      throw new Error("win32 snapshot discovery must not invoke a separate readStartTime()");
    });
    const winDeps = {
      platform: "win32" as const,
      exec: winExec,
      readStartTime: winReadStartTime,
    };
    // Whole-argument quoting: `"--user-data-dir=C:\Users\Alice Smith\..."`
    expect(processHasOperatorMarker(5201, marker, winDeps)).toBe("matching");
    expect(processProfileState(5201, winProfile, winDeps)).toBe("matching");
    // Value-only quoting: `--user-data-dir="C:\Users\Alice Smith\..."`
    expect(processHasOperatorMarker(5202, marker, winDeps)).toBe("matching");
    expect(processProfileState(5202, winProfile, winDeps)).toBe("matching");
    // Unmarked foreign Chrome with whole-argument quoting: profile matches, marker is stale.
    expect(processProfileState(5203, winProfile, winDeps)).toBe("matching");
    expect(processHasOperatorMarker(5203, marker, winDeps)).toBe("stale");

    const winFound = findMarkedProfileProcesses(winProfile, marker, winDeps);
    expect(winReadStartTime).not.toHaveBeenCalled();
    expect(winFound).toHaveLength(2);
    expect(winFound[0]).toMatchObject({
      pid: 5201,
      start_time: `win32:${winTs5201}`,
      process_marker: marker,
    });
    expect(winFound[1]).toMatchObject({
      pid: 5202,
      start_time: `win32:${winTs5202}`,
      process_marker: marker,
    });
    expect(profileProcessIdentityState(winFound[0]!, winProfile, {}, winDeps)).toBe("matching");
    expect(profileProcessIdentityState(winFound[1]!, winProfile, {}, winDeps)).toBe("matching");

    // End-to-end fenceStaleProfileOwner using macOS atomic discovery + revalidation:
    // fences 4101 via real profileProcessIdentityState & signalProfileProcess, refuses unmarked foreign 4102.
    writeFileSync(
      join(darwinProfile, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: 2147483640,
        start_time: "99999999",
        launch_marker: marker,
        updated_at: new Date().toISOString(),
      }),
    );
    const fencedDarwin = await fenceStaleProfileOwner(darwinProfile, {
      readStartTime: () => ({ state: "missing" }),
      readLockHolder: () =>
        darwin4101Alive ? { host: hostname(), pid: 4101, stale: false } : null,
      processInspection: darwinDeps,
      kill: (pid) => {
        if (pid === 4101) darwin4101Alive = false;
      },
      gracefulExitTimeoutMs: 50,
      pollIntervalMs: 5,
    });
    expect(fencedDarwin.signalledOrphanChrome).toBe(true);
    expect(fencedDarwin.fencedStaleMetadata).toBe(true);

    // Unmarked foreign Chrome (4102) MUST still be refused with `profile_busy` and NEVER signalled.
    const foreignKills: number[] = [];
    await expect(
      fenceStaleProfileOwner(darwinProfile, {
        readLockHolder: () => ({ host: hostname(), pid: 4102, stale: false }),
        processInspection: darwinDeps,
        kill: (pid) => {
          foreignKills.push(pid);
        },
      }),
    ).rejects.toMatchObject({ code: "profile_busy" });
    expect(foreignKills).toEqual([]);
  });

  it("rejects and refuses to signal a recycled PID whose process identity changes between enumeration and verification on macOS and Windows", async () => {
    const marker = "m2-pid-reuse-marker";

    // 1. Windows PID recycling: PID 6101 is enumerated as the marked survivor, then exits
    //    and is reused by an unmarked foreign Chrome on the SAME profile (new CreationDate).
    const winProfile = "C:\\Users\\Alice Smith\\.trusty-squire\\profiles\\reuse";
    const oldWinTs = "2026-12-10T18:00:00.0000000Z";
    const newWinTs = "2026-12-10T18:00:01.0000000Z";
    let winRecycled = false;
    const winReuseDeps = {
      platform: "win32" as const,
      exec: (_cmd: string, args: readonly string[]): string => {
        const script = args[args.length - 1] ?? "";
        if (script.includes("ProcessId = 6101")) {
          return winRecycled
            ? `${newWinTs}\t"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${winProfile}" about:blank`
            : `${oldWinTs}\t"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${winProfile}" "${OPERATOR_BROWSER_MARKER_FLAG}${marker}" --headless=new`;
        }
        // Process-list enumeration snapshot captures the original marked survivor before PID reuse.
        return `6101\t${oldWinTs}\t"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${winProfile}" "${OPERATOR_BROWSER_MARKER_FLAG}${marker}" --headless=new`;
      },
    };
    const winCandidates = findMarkedProfileProcesses(winProfile, marker, winReuseDeps);
    expect(winCandidates).toHaveLength(1);
    expect(winCandidates[0]!.start_time).toBe(`win32:${oldWinTs}`);
    expect(winCandidates[0]!.process_marker).toBe(marker);

    // PID 6101 is now recycled to an unmarked foreign Chrome using the SAME profile path.
    winRecycled = true;
    const winKills: number[] = [];
    expect(profileProcessIdentityState(winCandidates[0]!, winProfile, {}, winReuseDeps)).toBe(
      "stale",
    );
    expect(
      signalProfileProcess(
        winCandidates[0]!,
        winProfile,
        "SIGINT",
        (pid) => winKills.push(pid),
        winReuseDeps,
      ),
    ).toBe(false);
    expect(winKills).toEqual([]);

    // 2. macOS same-second PID recycling: even if a replacement unmarked foreign Chrome on the
    //    same profile reuses PID 6201 within the same `lstart` second, revalidation checks
    //    `process_marker` and refuses to signal it; `fenceStaleProfileOwner` refuses `profile_busy`.
    const macProfile = join(profilesDir, "mac-pid-reuse");
    mkdirSync(macProfile, { recursive: true });
    const sharedSecond = "Thu Dec 10 18:05:00 2026";
    let macRecycled = false;
    const macReuseDeps = {
      platform: "darwin" as const,
      exec: (_cmd: string, args: readonly string[]): string => {
        if (args.includes("-axo")) {
          // Enumeration observes the marked survivor, then PID 6201 is immediately recycled
          // before verification/signaling runs.
          const line = `  6201 ${sharedSecond} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${macProfile} ${OPERATOR_BROWSER_MARKER_FLAG}${marker} --headless=new`;
          macRecycled = true;
          return line;
        }
        if (args.includes("6201")) {
          return macRecycled
            ? `${sharedSecond} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${macProfile} about:blank`
            : `${sharedSecond} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${macProfile} ${OPERATOR_BROWSER_MARKER_FLAG}${marker} --headless=new`;
        }
        return "";
      },
    };

    writeFileSync(
      join(macProfile, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: 2147483641,
        start_time: "99999999",
        launch_marker: marker,
        updated_at: new Date().toISOString(),
      }),
    );
    const macKills: number[] = [];
    // Simulate a live replacement Chrome holding SingletonLock after enumeration observed the old survivor.
    await expect(
      fenceStaleProfileOwner(macProfile, {
        readStartTime: () => ({ state: "missing" }),
        readLockHolder: () => (macRecycled ? { host: hostname(), pid: 6201, stale: false } : null),
        processInspection: macReuseDeps,
        kill: (pid) => {
          macKills.push(pid);
        },
      }),
    ).rejects.toMatchObject({ code: "profile_busy" });
    expect(macRecycled).toBe(true);
    expect(macKills).toEqual([]);
  });

  it("clears inherited LC_* overrides and pins LANG=C, LC_CTYPE=UTF-8, LC_TIME=C, and TZ=UTC on macOS ps reads, preserving non-ASCII profile paths", async () => {
    const marker = "m2-darwin-locale-marker";
    const macProfile = join(profilesDir, "Café", "work");
    mkdirSync(macProfile, { recursive: true });

    const inheritedEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      LC_ALL: "ja_JP.UTF-8",
      LC_TIME: "ja_JP.UTF-8",
      LC_CTYPE: "C",
      // Invalid category previously masked by valid LC_ALL; leaking it causes
      // Apple's `setlocale(LC_ALL, "")` to roll back every category (including LC_CTYPE) to C.
      LC_NUMERIC: "invalid_LOCALE.UTF-8",
      LC_MONETARY: "broken_LOCALE",
      LANG: "ja_JP.UTF-8",
      TZ: "Asia/Tokyo",
    };
    const psEnv = darwinPsEnv(inheritedEnv);
    expect(psEnv.LC_ALL).toBeUndefined();
    expect(psEnv.LC_NUMERIC).toBeUndefined();
    expect(psEnv.LC_MONETARY).toBeUndefined();
    expect(Object.keys(psEnv).filter((k) => k.startsWith("LC_")).sort()).toEqual([
      "LC_CTYPE",
      "LC_TIME",
    ]);
    expect(psEnv).toMatchObject({
      PATH: "/usr/bin:/bin",
      LANG: "C",
      LC_CTYPE: "UTF-8",
      LC_TIME: "C",
      TZ: "UTC",
    });

    const canonicalBrokerTs = "Thu Dec 10 08:40:00 2026";
    const canonicalChromeTs = "Thu Dec 10 08:45:12 2026";
    const validLocales = new Set(["C", "POSIX", "UTF-8", "ja_JP.UTF-8", "en_US.UTF-8"]);
    // Simulated Apple `setlocale(LC_ALL, "")` + `ps`:
    // - If `LC_ALL` is absent and ANY `LC_*` or `LANG` has an invalid locale, libc rolls back ALL
    //   categories to `C` (which breaks UTF-8 rendering in vis(3)!).
    const resolveAppleLocales = (
      env: NodeJS.ProcessEnv | undefined,
    ): { time: string; ctype: string } => {
      if (env?.LC_ALL) {
        if (!validLocales.has(env.LC_ALL)) return { time: "C", ctype: "C" };
        return { time: env.LC_ALL, ctype: env.LC_ALL };
      }
      const fallback = env?.LANG || "C";
      const categories = [
        fallback,
        ...Object.entries(env ?? {})
          .filter(([k, v]) => k.startsWith("LC_") && v !== undefined && v !== "")
          .map(([, v]) => v!),
      ];
      if (categories.some((loc) => !validLocales.has(loc))) {
        // FreeBSD/Apple setlocale rollback: every category reverts to C.
        return { time: "C", ctype: "C" };
      }
      return {
        time: env?.LC_TIME || fallback,
        ctype: env?.LC_CTYPE || fallback,
      };
    };
    const formatAppleLstart = (
      canonical: string,
      env: NodeJS.ProcessEnv | undefined,
    ): string => {
      if (resolveAppleLocales(env).time === "C" && env?.TZ === "UTC") {
        return canonical;
      }
      return "2026 12月 10 17:45:12";
    };
    const renderAppleArgs = (
      raw: string,
      env: NodeJS.ProcessEnv | undefined,
    ): string => {
      const ctype = resolveAppleLocales(env).ctype;
      if (/utf-?8/i.test(ctype)) {
        return raw;
      }
      // Escape non-ASCII bytes the way BSD vis(3) does under LC_CTYPE=C / rollback to C.
      return raw.replace(/[^\x20-\x7e]/g, (ch) =>
        Array.from(Buffer.from(ch, "utf8"))
          .map((b) => `\\M-${String.fromCharCode(b & 0x7f)}`)
          .join(""),
      );
    };

    const observedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    let chromeAlive = true;
    const rawChromeArgs = `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${macProfile} ${OPERATOR_BROWSER_MARKER_FLAG}${marker} --headless=new`;
    const darwinLocaleDeps = {
      platform: "darwin" as const,
      env: inheritedEnv,
      exec: (
        _cmd: string,
        args: readonly string[],
        options?: { env?: NodeJS.ProcessEnv },
      ): string => {
        observedEnvs.push(options?.env);
        const brokerTs = formatAppleLstart(canonicalBrokerTs, options?.env);
        const chromeTs = formatAppleLstart(canonicalChromeTs, options?.env);
        const renderedArgs = renderAppleArgs(rawChromeArgs, options?.env);
        if (args.includes("-axo")) {
          return chromeAlive ? `  7101 ${chromeTs} ${renderedArgs}` : "";
        }
        if (args.includes("7100") && args.includes("lstart=")) {
          return `${brokerTs}\n`;
        }
        if (args.includes("7101") && args.includes("lstart=,args=")) {
          return chromeAlive ? `${chromeTs} ${renderedArgs}` : "";
        }
        return "";
      },
      existsState: (pid: number) =>
        pid === 7101 && !chromeAlive
          ? { state: "missing" as const }
          : pid === 7099
            ? { state: "missing" as const }
            : { state: "unknown" as const },
    };

    // 1. Broker birth record uses stable C/UTC timestamp even with ja_JP.UTF-8 + invalid LC_NUMERIC inherited.
    const brokerBirth = processBirthIdentity(7100, darwinLocaleDeps);
    expect(brokerBirth).toEqual({
      pid: 7100,
      start_time: `darwin:${canonicalBrokerTs}`,
    });

    // 2. Non-ASCII profile path (`Café/work`) is preserved unescaped and matched during discovery & verification.
    expect(processProfileState(7101, macProfile, darwinLocaleDeps)).toBe("matching");
    const found = findMarkedProfileProcesses(macProfile, marker, darwinLocaleDeps);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      pid: 7101,
      start_time: `darwin:${canonicalChromeTs}`,
      process_marker: marker,
    });
    expect(profileProcessIdentityState(found[0]!, macProfile, {}, darwinLocaleDeps)).toBe(
      "matching",
    );

    // 3. End-to-end crash recovery fences the survivor on the non-ASCII path cleanly.
    writeFileSync(
      join(macProfile, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: 7099,
        start_time: `darwin:${canonicalBrokerTs}`,
        launch_marker: marker,
        updated_at: new Date().toISOString(),
      }),
    );
    const fenced = await fenceStaleProfileOwner(macProfile, {
      readLockHolder: () => (chromeAlive ? { host: hostname(), pid: 7101, stale: false } : null),
      processInspection: darwinLocaleDeps,
      kill: (pid) => {
        if (pid === 7101) chromeAlive = false;
      },
      gracefulExitTimeoutMs: 50,
      pollIntervalMs: 5,
    });
    expect(fenced.signalledOrphanChrome).toBe(true);
    expect(fenced.fencedStaleMetadata).toBe(true);
    expect(observedEnvs.length).toBeGreaterThanOrEqual(4);
    for (const env of observedEnvs) {
      expect(env?.LC_ALL).toBeUndefined();
      expect(env?.LC_NUMERIC).toBeUndefined();
      expect(env?.LC_MONETARY).toBeUndefined();
      expect(env).toMatchObject({
        LANG: "C",
        LC_CTYPE: "UTF-8",
        LC_TIME: "C",
        TZ: "UTC",
      });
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

  it("pins before slow page.share startup, rolls back on cancellation, releases pin on tunnel loss, and ends active share before secret fill", async () => {
    vi.useFakeTimers();
    const authority = new BrokerAuthority();
    const principal = { agentId: "agent_share_life", clientId: "client_share_life" };
    const ctx1 = asOpaqueContextId("ctx_s1");
    const page1 = asOpaquePageId("page_s1");
    const ephCtx = asOpaqueContextId("ctx_s_eph");
    const ephPage = asOpaquePageId("page_s_eph");
    let ephClosed = false;
    const events: string[] = [];

    const pages = [
      {
        handle: { contextId: ctx1, pageId: page1, docGen: asDocumentGeneration(1) },
        url: "https://shop.example/login",
        origin: "https://shop.example",
      },
    ];
    const driver: ReplDriverBackend = {
      listPages: async () => [...pages],
      currentPage: async () => pages[0]!,
      newPage: async () => pages[0]!,
      closePage: async () => undefined,
      newContext: async ({ url } = {}) => {
        ephClosed = false;
        const created = {
          handle: { contextId: ephCtx, pageId: ephPage, docGen: asDocumentGeneration(1) },
          url: url ?? "https://shop.example/eph",
          origin: "https://shop.example",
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
      type: async (_target, _text, sealed) => {
        events.push(sealed ? "secret_fill" : "plain_fill");
      },
      select: async () => "",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () =>
        ({ url: "https://shop.example/login", title: "Login", elements: [] }) as never,
    };

    const vault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => ({ username: "alice", password: "s3cret-password" }),
      resolveOtpSecret: async () => null,
      resolveCardSecret: async () => null,
    };

    let resolveSlowStart!: (v: { url: string; expiresAt: string; control: "agent" }) => void;
    let notifyStartEntered: (() => void) | null = null;
    let startEntered = new Promise<void>((r) => {
      notifyStartEntered = r;
    });
    const resetStartGate = (): void => {
      startEntered = new Promise<void>((r) => {
        notifyStartEntered = r;
      });
    };
    let lastOnEnded: (() => void) | undefined;
    let stopShareCalls = 0;

    const sessionId = await authority.open(principal, async () => ({
      targetId: "t_share_life",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));

    let shareLive = false;
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver,
      vault,
      defaultEphemeralIdleTtlMs: 300,
      liveShare: {
        startShare: async ({ onEnded }) => {
          shareLive = false;
          lastOnEnded = () => {
            shareLive = false;
            onEnded?.();
          };
          const started = await new Promise<{
            url: string;
            expiresAt: string;
            control: "agent";
          }>((resolve) => {
            resolveSlowStart = resolve;
            notifyStartEntered?.();
          });
          shareLive = true;
          return started;
        },
        stopShare: async () => {
          shareLive = false;
          stopShareCalls += 1;
          events.push("stop_share");
          return { stopped: true };
        },
        isShareLive: () => shareLive,
      },
    });

    // 1. Slow startup: pin MUST be acquired BEFORE tunnel startup AND a concurrent
    //    `page.shareStatus` check while the tunnel is still pending MUST NOT drop the pin.
    await bridge.dispatch("c_eph1", "browser.newContext", {
      ephemeral: true,
      url: "https://shop.example/eph",
    });
    resetStartGate();
    const slowSharePromise = bridge.dispatch("c_slow_share", "page.share", {
      contextId: ephCtx,
      pageId: ephPage,
      reason: "Slow tunnel startup",
    });
    await startEntered;
    const statusWhilePending = await bridge.dispatch("c_status_pending", "page.shareStatus", {});
    expect(statusWhilePending.ok).toBe(true);
    expect(statusWhilePending.result).toEqual({ active: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ephClosed).toBe(false);
    expect(bridge.isEphemeralContextTracked(ephCtx)).toBe(true);

    resolveSlowStart({
      url: "https://share.test/s/slow/",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      control: "agent",
    });
    const slowShareRes = await slowSharePromise;
    expect(slowShareRes.ok).toBe(true);
    expect(bridge.isShareActive()).toBe(true);

    // 2. Tunnel loss (`onEnded`) MUST release the share pin and let the overdue ephemeral context reap.
    lastOnEnded?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.isShareActive()).toBe(false);
    expect(ephClosed).toBe(true);

    // 3. Cancellation mid-startup MUST release the pin immediately and roll back when slow start completes.
    await bridge.dispatch("c_eph2", "browser.newContext", {
      ephemeral: true,
      url: "https://shop.example/eph",
    });
    resetStartGate();
    const abortController = new AbortController();
    const cancelledSharePromise = bridge.dispatch(
      "c_cancel_share",
      "page.share",
      { contextId: ephCtx, pageId: ephPage, reason: "Will cancel" },
      abortController.signal,
    );
    await startEntered;
    await vi.advanceTimersByTimeAsync(400);
    expect(ephClosed).toBe(false);
    abortController.abort(new BrokerRefusal("cancelled", "User cancelled share"));
    const cancelledRes = await cancelledSharePromise;
    expect(cancelledRes.ok).toBe(false);
    expect(cancelledRes.error?.code).toBe("cancelled");
    const stopsBeforeLateResolve = stopShareCalls;
    resolveSlowStart({
      url: "https://share.test/s/late/",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      control: "agent",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopShareCalls).toBeGreaterThan(stopsBeforeLateResolve);
    expect(ephClosed).toBe(true);

    // 4. Ceremony starting AFTER sharing MUST stop the active viewer before secret fill.
    resetStartGate();
    const shareBeforeLoginPromise = bridge.dispatch("c_share_before_login", "page.share", {
      contextId: ctx1,
      pageId: page1,
      reason: "Human viewed page before login",
    });
    await startEntered;
    resolveSlowStart({
      url: "https://share.test/s/prelogin/",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      control: "agent",
    });
    expect((await shareBeforeLoginPromise).ok).toBe(true);
    expect(bridge.isShareActive()).toBe(true);
    events.length = 0;

    const loginRes = await bridge.dispatch("c_login", "vault.login", {
      contextId: ctx1,
      pageId: page1,
      docGen: 1,
      credentialId: "cred_1",
      topOrigin: "https://shop.example",
      fields: {
        usernameTarget: { kind: "selector", selector: "#user" },
        passwordTarget: { kind: "selector", selector: "#pass" },
      },
    });
    expect(loginRes.ok).toBe(true);
    expect(bridge.isShareActive()).toBe(false);
    const stopIndex = events.indexOf("stop_share");
    const secretIndex = events.indexOf("secret_fill");
    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(secretIndex).toBeGreaterThan(stopIndex);

    bridge.close("test_done");
  });

  it("arbitrates REPL page mutations with human share control, expires abandoned approval pins, and forwards foreground handback", async () => {
    vi.useFakeTimers();
    const authority = new BrokerAuthority();
    const principal = { agentId: "agent_arb", clientId: "client_arb" };
    const ctx1 = asOpaqueContextId("ctx_arb");
    const page1 = asOpaquePageId("page_arb");
    const ephCtx = asOpaqueContextId("ctx_arb_eph");
    const ephPage = asOpaquePageId("page_arb_eph");
    let ephClosed = false;
    let clicked = false;
    let pageClosed = false;
    let foregroundRequested = false;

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
      closePage: async () => {
        pageClosed = true;
      },
      newContext: async ({ url } = {}) => {
        ephClosed = false;
        const created = {
          handle: { contextId: ephCtx, pageId: ephPage, docGen: asDocumentGeneration(1) },
          url: url ?? "https://shop.example/eph",
          origin: "https://shop.example",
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
      click: async () => {
        clicked = true;
      },
      type: async () => undefined,
      select: async () => "",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () =>
        ({ url: "https://shop.example/", title: "Shop", elements: [] }) as never,
    };

    const journal = new CeremonyJournal(join(root, "approval-ttl.wal.sqlite"));
    const approvalGate: {
      resolve?: (value: {
        approved: false;
        pending: true;
        approvalId: string;
        approvalUrl: string;
      }) => void;
    } = {};
    const vault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => null,
      resolveOtpSecret: async () => null,
      resolveCardSecret: async () => null,
      requestApproval: async (req) =>
        await new Promise((resolve) => {
          approvalGate.resolve = resolve;
          if (req.approvalId !== "appr_slow_first") {
            resolve({
              approved: false,
              pending: true,
              approvalId: req.approvalId,
              approvalUrl: "https://approve.test/a1",
            });
          }
        }),
    };

    let releaseHumanControl!: () => void;
    let humanControlActive = true;
    const humanControlWait = new Promise<void>((r) => {
      releaseHumanControl = () => {
        humanControlActive = false;
        r();
      };
    });

    const sessionId = await authority.open(principal, async () => ({
      targetId: "t_arb",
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
      journal,
      defaultEphemeralIdleTtlMs: 200,
      pendingApprovalPinTtlMs: 500,
      withAgentAction: async (action) => {
        if (humanControlActive) await humanControlWait;
        return await action();
      },
      liveShare: {
        startShare: async ({ foreground }) => {
          foregroundRequested = foreground === true;
          return {
            url: "https://share.test/s/fg/",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            control: "agent",
            ...(foreground === true
              ? { foreground: { tabActivated: true, focused: true, mode: "headed" as const } }
              : {}),
          };
        },
        stopShare: async () => ({ stopped: true }),
      },
    });

    try {
      // 1. Foreground handback flag propagates cleanly through `page.share({ foreground: true })`.
      const fgShare = await bridge.dispatch("c_fg", "page.share", {
        contextId: ctx1,
        pageId: page1,
        reason: "Native OS passkey prompt",
        foreground: true,
      });
      expect(fgShare.ok).toBe(true);
      expect(foregroundRequested).toBe(true);
      expect(fgShare.result).toMatchObject({
        status: "needs_owner_action",
        foreground: { tabActivated: true, focused: true, mode: "headed" },
      });
      await bridge.dispatch("c_fg_stop", "page.stopShare", {});

      // 2. While human has control, BOTH `page.click` and `browser.closePage` yield until human releases control,
      //    while read-only `page.observe` proceeds.
      const clickPromise = bridge.dispatch("c_click", "page.click", {
        contextId: ctx1,
        pageId: page1,
        target: { kind: "selector", selector: "#buy" },
      });
      const closePagePromise = bridge.dispatch("c_close_page", "browser.closePage", {
        pageId: page1,
      });
      const obsRes = await bridge.dispatch("c_obs", "page.observe", {
        contextId: ctx1,
        pageId: page1,
      });
      expect(obsRes.ok).toBe(true);
      expect(clicked).toBe(false);
      expect(pageClosed).toBe(false);
      releaseHumanControl();
      expect((await clickPromise).ok).toBe(true);
      expect((await closePagePromise).ok).toBe(true);
      expect(clicked).toBe(true);
      expect(pageClosed).toBe(true);

      // 3. Slow first `vault.grant` approval MUST pin BEFORE `requestApproval` resolves,
      //    then transfer to the bounded pending-approval pin which expires when abandoned.
      await bridge.dispatch("c_eph_appr", "browser.newContext", {
        ephemeral: true,
        url: "https://shop.example/eph",
      });
      const pendingPromise = bridge.dispatch("c_grant_pending", "vault.grant", {
        contextId: ephCtx,
        pageId: ephPage,
        docGen: 1,
        kind: "payment",
        topOrigin: "https://shop.example",
        recipientFrameOrigin: "https://shop.example",
        approvalId: "appr_slow_first",
      });
      // Advance WELL past ephemeral idle TTL (200ms) BEFORE the first approval reply arrives!
      await vi.advanceTimersByTimeAsync(400);
      expect(ephClosed).toBe(false);
      approvalGate.resolve?.({
        approved: false,
        pending: true,
        approvalId: "appr_slow_first",
        approvalUrl: "https://approve.test/slow",
      });
      const pending = await pendingPromise;
      expect(pending.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(350);
      expect(ephClosed).toBe(false);

      // Advance past `pendingApprovalPinTtlMs` (500ms) -> abandoned approval unpins and overdue context reaps.
      await vi.advanceTimersByTimeAsync(200);
      expect(ephClosed).toBe(true);
    } finally {
      bridge.close("test_done");
      journal.close();
    }
  });

  it("reports bringToForeground focused: true ONLY with verified platform focus evidence (never bounds alone), and cleans up sessionless vault bridges", async () => {
    const makeController = (opts: {
      mode: "headed" | "headless";
      bringToFrontThrows?: boolean;
      bounds?: { windowState?: string; left?: number; top?: number };
    }) => {
      const controller = new BrowserController({ humanize: false });
      (
        controller as unknown as {
          processOwner: {
            launchMode: string;
            browser: unknown;
            ownedProcessIdentity: () => {
              host: string;
              pid: number;
              start_time: string;
              user_data_dir: string;
            };
          };
        }
      ).processOwner = {
        launchMode: opts.mode,
        ownedProcessIdentity: () => ({
          host: hostname(),
          pid: 12345,
          start_time: "1",
          user_data_dir: defaultDir,
        }),
        browser: {
          newBrowserCDPSession: async () => ({
            send: async (method: string) => {
              if (method === "Browser.getWindowForTarget") {
                return {
                  windowId: 7,
                  bounds: opts.bounds ?? { windowState: "normal", left: 99999, top: 99999 },
                };
              }
              return {};
            },
            detach: async () => undefined,
          }),
        },
      };
      const fakePage = {
        isClosed: () => false,
        bringToFront: async () => {
          if (opts.bringToFrontThrows) throw new Error("bringToFront failed");
        },
        context: () => ({
          browser: () =>
            (controller as unknown as { processOwner: { browser: unknown } }).processOwner.browser,
          newCDPSession: async () => ({
            send: async () => ({ targetInfo: { targetId: "tgt_1" } }),
            detach: async () => undefined,
          }),
        }),
      };
      return { controller, fakePage: fakePage as never };
    };

    // Normal window positioned beyond right/bottom of displays without platform focus proof -> focused: false, tabActivated: true!
    const offscreenRightBottom = makeController({
      mode: "headed",
      bounds: { windowState: "normal", left: 99999, top: 99999 },
    });
    expect(
      await offscreenRightBottom.controller.bringToForeground(offscreenRightBottom.fakePage, {
        verifyPlatformFocus: async () => false,
      }),
    ).toEqual({
      tabActivated: true,
      focused: false,
      mode: "headed",
    });

    // Verified platform focus evidence -> focused: true, tabActivated: true.
    const verifiedFocus = makeController({ mode: "headed" });
    expect(
      await verifiedFocus.controller.bringToForeground(verifiedFocus.fakePage, {
        verifyPlatformFocus: async () => true,
      }),
    ).toEqual({
      tabActivated: true,
      focused: true,
      mode: "headed",
    });

    // Tab activation failure -> tabActivated: false, focused: false.
    const failedTab = makeController({ mode: "headed", bringToFrontThrows: true });
    expect(
      await failedTab.controller.bringToForeground(failedTab.fakePage, {
        verifyPlatformFocus: async () => true,
      }),
    ).toEqual({
      tabActivated: false,
      focused: false,
      mode: "headed",
    });

    // Headless mode -> tabActivated: true, focused: false.
    const headless = makeController({ mode: "headless" });
    expect(
      await headless.controller.bringToForeground(headless.fakePage, {
        verifyPlatformFocus: async () => true,
      }),
    ).toEqual({
      tabActivated: true,
      focused: false,
      mode: "headless",
    });

    // 2. Repeated one-shot sessionless vault RPCs must NOT leak producer silencers on CeremonyGate.
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.m2.test" });
    const principal = { agentId: "agent_sl", clientId: "client_sl" };
    const silencersSet = (
      broker.authority.ceremonyGate as unknown as { silencers: Set<unknown> }
    ).silencers;
    const before = silencersSet.size;
    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await broker.rpc(
          principal,
          { rpcVersion: 1, method: "vault.list", params: {} },
          `req_sl_${i}`,
        );
        expect(res.ok).toBe(true);
      }
      expect(silencersSet.size).toBe(before);
    } finally {
      await broker.shutdown();
    }
  });

  it("drains stale named profiles at daemon startup without disturbing live-leased profiles", async () => {
    const staleDir = join(profilesDir, "stale-startup");
    const liveDir = join(profilesDir, "live-startup");
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(liveDir, { recursive: true });
    writeFileSync(
      join(staleDir, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: 2147483640,
        start_time: "99999999",
        updated_at: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(liveDir, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: hostname(),
        pid: process.pid,
        start_time: "12345",
        updated_at: new Date().toISOString(),
      }),
    );
    const liveLease = acquireProfileOperationGuard(liveDir);
    try {
      const drained = await drainStaleNamedProfilesAtStartup(profilesDir);
      expect(drained).toEqual(["stale-startup"]);
      expect(existsSync(join(staleDir, PROFILE_BROKER_OWNER_FILE))).toBe(false);
      expect(existsSync(join(liveDir, PROFILE_BROKER_OWNER_FILE))).toBe(true);
    } finally {
      liveLease.release();
    }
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

  it("preserves broker typed owner-action refusal on open in both CLI and MCP ReplToolRuntime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m2-open-wall-"));
    const sock = join(dir, "broker.sock");
    const wall = {
      wall: "google_session",
      message: "Reconnect Google before starting",
      resume: "connect",
    };
    const listener = await listenBroker(sock, {
      connected: () => ({ capabilities: BROKER_CAPABILITIES }),
      call: async (_principal, method) => {
        if (method === "open") {
          return {
            observation: {
              session_id: "sess_wall_1",
              needs_user: wall,
            },
          };
        }
        throw new BrokerRefusal("unknown_method", method);
      },
      abort: () => false,
      disconnect: async () => undefined,
    });
    try {
      const out = captureStream();
      const err = captureStream();
      const code = await runReplCli(
        ["exec", "--socket", sock, "--url", "https://example.com", "-e", "return 1", "--json"],
        { stdout: out.stream, stderr: err.stream, isTTY: false, guard: testGuard },
      );
      expect(code).toBe(CLI_EXIT_RUNTIME_ERROR);
      const parsed = JSON.parse(out.read()) as {
        ok: boolean;
        status: string;
        error: { code: string; message: string };
        needsOwnerAction: { status: string; reason: string; receiptId: string };
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.status).toBe("needs_owner_action");
      expect(parsed.error).toEqual({
        code: "google_session",
        message: "Reconnect Google before starting",
      });
      expect(parsed.needsOwnerAction).toEqual({
        status: "needs_owner_action",
        reason: "Reconnect Google before starting",
        receiptId: "sess_wall_1",
      });

      const runtime = new ReplToolRuntime({
        invoke: async () => ({}),
        assertRpcV1: async () => undefined,
        createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
        openReplSession: async () => ({
          observation: { session_id: "sess_wall_1", needs_user: wall } as never,
        }),
      });
      const mcpRes = await runtime.execute({ url: "https://example.com", code: "return 1" });
      expect(mcpRes.ok).toBe(false);
      expect(mcpRes.status).toBe("needs_owner_action");
      expect(mcpRes.error).toEqual({
        code: "google_session",
        message: "Reconnect Google before starting",
      });
    } finally {
      await listener.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits Milestone 2 open keys against a Milestone 1 (rpcV1-only) broker and refuses --profile/--ephemeral with broker_upgrade_required", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m2-m1-compat-"));
    const sock = join(dir, "broker.sock");
    const m1AllowedOpenKeys = new Set([
      "serviceUrl",
      "deliverCredentials",
      "format",
      "proxy",
      "initialObservation",
      "ceremony",
      "account",
    ]);
    const receivedOpenPayloads: Array<Record<string, unknown>> = [];
    const listener = await listenBroker(sock, {
      // Simulate a Milestone 1 broker: advertises `rpcV1: true` ONLY (no `multiSessionV1`).
      connected: () => ({ capabilities: { rpcV1: true } }),
      call: async (_principal, method, params) => {
        if (method === "open") {
          receivedOpenPayloads.push(params);
          for (const key of Object.keys(params)) {
            if (!m1AllowedOpenKeys.has(key)) {
              throw new BrokerRefusal("invalid_arguments", `Unrecognized key(s) in object: '${key}'`);
            }
          }
          return {
            sessionId: "m1_sess_1",
            observation: { session_id: "m1_sess_1", url: params.serviceUrl },
          };
        }
        if (method === "close") {
          return { closed: true, result: { closed: true } };
        }
        throw new BrokerRefusal("unknown_method", method);
      },
      abort: () => false,
      disconnect: async () => undefined,
    });
    const forwarder = new OperatorForwarder(sock, testGuard);
    try {
      // 1. Default REPL open via OperatorForwarder omits `background` so strict M1 open schema accepts it!
      const opened = await forwarder.openReplSession(
        "https://example.com",
        "req_m1_default",
        undefined,
        undefined,
        { background: true },
      );
      expect(opened.sessionId).toBe("m1_sess_1");
      expect(receivedOpenPayloads[0]).not.toHaveProperty("background");
      expect(receivedOpenPayloads[0]).not.toHaveProperty("profile");
      expect(receivedOpenPayloads[0]).not.toHaveProperty("ephemeral");

      // 2. Named profile or ephemeral via OperatorForwarder against M1 broker fails cleanly with `broker_upgrade_required`.
      await expect(
        forwarder.openReplSession("https://example.com", "req_m1_profile", undefined, undefined, {
          profile: "work",
        }),
      ).rejects.toMatchObject({ code: "broker_upgrade_required" });

      // 3. Default CLI exec against M1 broker omits `background` and succeeds!
      const outOk = captureStream();
      const errOk = captureStream();
      const codeOk = await runReplCli(
        ["exec", "--socket", sock, "--url", "https://example.com", "-e", "return 42;", "--json"],
        { stdout: outOk.stream, stderr: errOk.stream, isTTY: false, guard: testGuard },
      );
      expect(codeOk).toBe(0);
      expect(JSON.parse(outOk.read()).value).toBe(42);
      expect(receivedOpenPayloads[receivedOpenPayloads.length - 1]).not.toHaveProperty("background");

      // 4. CLI `--ephemeral` against M1 broker fails cleanly with `broker_upgrade_required`.
      const outEph = captureStream();
      const errEph = captureStream();
      const codeEph = await runReplCli(
        [
          "exec",
          "--socket",
          sock,
          "--ephemeral",
          "--url",
          "https://example.com",
          "-e",
          "return 1;",
          "--json",
        ],
        { stdout: outEph.stream, stderr: errEph.stream, isTTY: false, guard: testGuard },
      );
      expect(codeEph).toBe(4);
      expect(JSON.parse(outEph.read()).error.code).toBe("broker_upgrade_required");
    } finally {
      await forwarder.close().catch(() => undefined);
      await listener.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors explicit repl --close in interactive mode even when a live share is active", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m2-repl-close-"));
    const sock = join(dir, "broker.sock");
    let closedCalled = false;
    let handoffCalled = false;
    const listener = await listenBroker(sock, {
      connected: () => ({ capabilities: BROKER_CAPABILITIES }),
      call: async (_principal, method, params) => {
        if (method === "open") {
          return { sessionId: "sess_ic", observation: { session_id: "sess_ic" } };
        }
        if (method === "rpc") {
          if (params.method === "page.share") {
            return {
              rpcVersion: 1,
              ok: true,
              result: {
                status: "needs_owner_action",
                reason: "Interactive share",
                shareUrl: "https://share.test/s/ic/",
                receiptId: "r_share",
              },
              receipt: {
                version: 1,
                callId: "r_share",
                method: "page.share",
                status: "needs_owner_action",
                reason: "Interactive share",
                shareUrl: "https://share.test/s/ic/",
                principal: { agentId: "a", clientId: "c" },
                startedAt: Date.now(),
                finishedAt: Date.now(),
              },
            };
          }
          if (params.method === "page.shareStatus") {
            return {
              rpcVersion: 1,
              ok: true,
              result: { active: true },
              receipt: {
                version: 1,
                callId: "r_status",
                method: "page.shareStatus",
                status: "ok",
                principal: { agentId: "a", clientId: "c" },
                startedAt: Date.now(),
                finishedAt: Date.now(),
              },
            };
          }
        }
        if (method === "close") {
          closedCalled = true;
          return { closed: true, result: { closed: true } };
        }
        if (method === "handoff") {
          handoffCalled = true;
          return { sessionId: "sess_ic", resumeToken: "tok", handedOff: true };
        }
        throw new BrokerRefusal("unknown_method", method);
      },
      abort: () => false,
      disconnect: async () => undefined,
    });
    try {
      const stdin = new PassThrough();
      const out = captureStream();
      const err = captureStream();
      stdin.end(`await page.share({ reason: "Interactive share" })\n.exit\n`);
      const exitCode = await runReplCli(
        ["repl", "-i", "--close", "--socket", sock, "--url", "https://example.com", "--json"],
        { stdin, stdout: out.stream, stderr: err.stream, isTTY: false, guard: testGuard },
      );
      expect(exitCode).toBe(0);
      expect(closedCalled).toBe(true);
      expect(handoffCalled).toBe(false);
      const lines = out
        .read()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const finalEvent = lines[lines.length - 1]!;
      expect(finalEvent.event).toBe("session_closed");
      expect(finalEvent.closed).toBe(true);
      expect(finalEvent.resumeToken).toBeUndefined();
    } finally {
      await listener.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats stale_lease from page.shareStatus as terminal session expiry in both CLI and MCP ReplToolRuntime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m2-expired-share-"));
    const sock = join(dir, "broker.sock");
    let handoffCalled = false;
    let closeCalled = false;
    const listener = await listenBroker(sock, {
      connected: () => ({ capabilities: BROKER_CAPABILITIES }),
      call: async (_principal, method, params) => {
        if (method === "open") {
          return { sessionId: "sess_exp_1", observation: { session_id: "sess_exp_1" } };
        }
        if (method === "rpc") {
          if (params.method === "page.share") {
            return {
              rpcVersion: 1,
              ok: true,
              result: {
                status: "needs_owner_action",
                reason: "Share before expiry",
                shareUrl: "https://share.test/s/exp/",
                receiptId: "r_share_exp",
              },
              receipt: {
                version: 1,
                callId: "r_share_exp",
                method: "page.share",
                status: "needs_owner_action",
                reason: "Share before expiry",
                shareUrl: "https://share.test/s/exp/",
                principal: { agentId: "a", clientId: "c" },
                startedAt: Date.now(),
                finishedAt: Date.now(),
              },
            };
          }
          if (params.method === "page.shareStatus") {
            throw new BrokerRefusal("stale_lease", "Session expired");
          }
        }
        if (method === "handoff") {
          handoffCalled = true;
          throw new BrokerRefusal("stale_lease", "Should not attempt handoff");
        }
        if (method === "close") {
          if (typeof params.sessionId === "string" && params.sessionId.length > 0) {
            closeCalled = true;
            throw new BrokerRefusal("stale_lease", "Should not attempt session close");
          }
          return { closed: true };
        }
        throw new BrokerRefusal("unknown_method", method);
      },
      abort: () => false,
      disconnect: async () => undefined,
    });
    const forwarder = new OperatorForwarder(sock, testGuard);
    const mcpRuntime = new ReplToolRuntime(forwarder);
    try {
      // 1. CLI `exec` clears needs_owner_action, skips handoff/close, and reports sessionExpired + closed.
      const out = captureStream();
      const err = captureStream();
      const code = await runReplCli(
        [
          "exec",
          "--socket",
          sock,
          "--ephemeral",
          "--url",
          "https://example.com",
          "--json",
          "-e",
          `await page.share({ reason: "Share before expiry" }); return "done";`,
        ],
        { stdout: out.stream, stderr: err.stream, isTTY: false, guard: testGuard },
      );
      expect(code).toBe(0);
      expect(handoffCalled).toBe(false);
      expect(closeCalled).toBe(false);
      const cliPayload = JSON.parse(out.read()) as {
        ok: boolean;
        value: string;
        status?: string;
        needsOwnerAction?: unknown;
        resumeToken?: string;
        handoffError?: unknown;
        closed: boolean;
        sessionExpired?: boolean;
      };
      expect(cliPayload.ok).toBe(true);
      expect(cliPayload.value).toBe("done");
      expect(cliPayload.closed).toBe(true);
      expect(cliPayload.sessionExpired).toBe(true);
      expect(cliPayload.status).toBeUndefined();
      expect(cliPayload.needsOwnerAction).toBeUndefined();
      expect(cliPayload.resumeToken).toBeUndefined();
      expect(cliPayload.handoffError).toBeUndefined();

      // 2. MCP `ReplToolRuntime` applies the exact same terminal expiry handling.
      const mcpRes = await mcpRuntime.execute({
        ephemeral: true,
        url: "https://example.com",
        code: `await page.share({ reason: "Share before expiry" }); return "done";`,
      });
      expect(mcpRes.ok).toBe(true);
      expect(mcpRes.closed).toBe(true);
      expect(mcpRes.sessionExpired).toBe(true);
      expect(mcpRes.status).toBeUndefined();
      expect(mcpRes.needsOwnerAction).toBeUndefined();
    } finally {
      await mcpRuntime.closeAll().catch(() => undefined);
      await forwarder.close().catch(() => undefined);
      await listener.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
