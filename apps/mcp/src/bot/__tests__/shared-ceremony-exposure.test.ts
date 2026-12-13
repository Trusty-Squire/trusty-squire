// The ceremony tab has to land where the person running connect can see it,
// and the broker's own environment never decides that: its Chrome may sit on
// the machine's screen while connect runs over SSH, or on a private Xvfb
// while connect runs at the desk. So the tab counts as visible only when the
// holder is on the machine's own screen AND this connect is at that machine;
// every other case is exposed over ShareGateway (`live-share.ts`).

import { symlinkSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exposeCeremonyDisplay, type CeremonyTab } from "../broker/ceremony.js";
import { isCeremonyTabAlreadyVisible, sharedBrowserDisclosureWarning } from "../google-login.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempProfile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ts-ceremony-exposure-"));
  dirs.push(root);
  const profile = join(root, "profile");
  await mkdir(profile, { recursive: true, mode: 0o700 });
  return profile;
}

async function spawnHolder(env: NodeJS.ProcessEnv, profile?: string): Promise<ChildProcess> {
  const args = ["-e", "setInterval(() => undefined, 1000);"];
  if (profile !== undefined) args.push("--", `--user-data-dir=${profile}`);
  const child = spawn(process.execPath, args, {
    env,
    stdio: "ignore",
  });
  children.push(child);
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      process.kill(child.pid!, 0);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error("holder did not become ready");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return child;
}

async function holderOwnsProfile(profile: string, child: ChildProcess): Promise<void> {
  symlinkSync(`${hostname()}-${child.pid}`, join(profile, "SingletonLock"));
}

function fakeShareTab(
  startLiveShare: CeremonyTab["startLiveShare"] | null = vi.fn(async () => ({
    url: "https://share.example.test/s/tok-123/",
    stop: vi.fn(async () => undefined),
    sendHandoff: vi.fn(() => true),
  })),
): CeremonyTab {
  return {
    navigate: vi.fn(async () => undefined),
    observe: vi.fn(async () => []),
    click: vi.fn(async () => undefined),
    fetchText: vi.fn(async () => null),
    ...(startLiveShare !== null && startLiveShare !== undefined ? { startLiveShare } : {}),
    close: vi.fn(async () => undefined),
  };
}

describe("sharedBrowserDisclosureWarning", () => {
  it("prints one short sentence when the tab is in the browser the person uses", () => {
    const warning = sharedBrowserDisclosureWarning({ kind: "host_screen" });
    expect(warning).toMatch(/keep opening tabs in this browser/i);
    expect(
      warning!
        .trim()
        .split(/[.!?]+/)
        .filter((part) => part.trim() !== ""),
    ).toHaveLength(1);
  });

  it("prints nothing at all on a virtual or unreachable display", () => {
    expect(
      sharedBrowserDisclosureWarning({
        kind: "virtual",
        url: "https://share.example.test/s/tok-123/",
      }),
    ).toBeNull();
    expect(
      sharedBrowserDisclosureWarning({ kind: "unreachable", reason: "no display" }),
    ).toBeNull();
  });
});

describe("isCeremonyTabAlreadyVisible", () => {
  it("treats a non-owned host X11 display as already visible only when the caller has a local display", async () => {
    const profile = await tempProfile();
    const child = await spawnHolder({ DISPLAY: ":0", XAUTHORITY: "/home/user/.Xauthority" });
    await holderOwnsProfile(profile, child);

    expect(isCeremonyTabAlreadyVisible(profile, true, "linux")).toMatchObject({ visible: true });
    expect(isCeremonyTabAlreadyVisible(profile, false, "linux")).toEqual({ visible: false });
  });

  it("never treats a private broker Xvfb display (tsq-xvfb- or tsq-login-) as already visible", async () => {
    for (const prefix of ["tsq-xvfb-broker", "tsq-login-broker"]) {
      const profile = await tempProfile();
      const child = await spawnHolder({
        DISPLAY: ":99",
        XAUTHORITY: join(tmpdir(), prefix, "xauthority"),
      });
      await holderOwnsProfile(profile, child);
      expect(isCeremonyTabAlreadyVisible(profile, true, "linux")).toEqual({ visible: false });
    }
  });

  it("never treats macOS/Windows SSH callers (callerHasDisplay=false) as already visible", async () => {
    const profile = await tempProfile();
    expect(isCeremonyTabAlreadyVisible(profile, false, "darwin")).toEqual({ visible: false });
    expect(isCeremonyTabAlreadyVisible(profile, false, "win32")).toEqual({ visible: false });
    expect(isCeremonyTabAlreadyVisible(profile, true, "darwin")).toMatchObject({ visible: true });
    expect(isCeremonyTabAlreadyVisible(profile, true, "win32")).toMatchObject({ visible: true });
  });
});

describe("exposeCeremonyDisplay (ShareGateway exclusive)", () => {
  it("exposes via ShareGateway when the broker runs on a private Xvfb display", async () => {
    const profile = await tempProfile();
    const child = await spawnHolder({
      DISPLAY: ":99",
      XAUTHORITY: join(tmpdir(), "tsq-xvfb-broker", "xauthority"),
    });
    await holderOwnsProfile(profile, child);

    const stop = vi.fn(async () => undefined);
    const sendHandoff = vi.fn(() => true);
    const startLiveShare = vi.fn(async () => ({
      url: "https://share.example.test/s/xvfb-tok/",
      stop,
      sendHandoff,
    }));

    const exposure = await exposeCeremonyDisplay(
      {
        profileDir: profile,
        callerHasDisplay: true,
        confirmUrl: "https://trustysquire.ai/install?token=abc",
        ttlMs: 120_000,
        tab: fakeShareTab(startLiveShare),
        onExpired: vi.fn(),
      },
      { platform: "linux" },
    );

    expect(exposure).toMatchObject({
      kind: "exposed",
      url: "https://share.example.test/s/xvfb-tok/",
      transport: "live_share",
    });
    expect(startLiveShare).toHaveBeenCalledWith(
      expect.objectContaining({
        handoffBaseUrl: "https://trustysquire.ai",
        ttlMs: 120_000,
      }),
    );
  });

  it("reports already_visible on a local Linux host display without starting ShareGateway", async () => {
    const profile = await tempProfile();
    const child = await spawnHolder({ DISPLAY: ":0", XAUTHORITY: "/home/user/.Xauthority" });
    await holderOwnsProfile(profile, child);

    const startLiveShare = vi.fn();
    const exposure = await exposeCeremonyDisplay(
      {
        profileDir: profile,
        callerHasDisplay: true,
        confirmUrl: "https://trustysquire.ai/install?token=abc",
        tab: fakeShareTab(startLiveShare),
        onExpired: vi.fn(),
      },
      { platform: "linux" },
    );

    expect(exposure).toEqual({
      kind: "already_visible",
      reason: expect.stringMatching(/own screen/i),
    });
    expect(startLiveShare).not.toHaveBeenCalled();
  });

  it("reports unshowable when ShareGateway fails to start", async () => {
    const profile = await tempProfile();
    const startLiveShare = vi.fn(async () => {
      throw new Error("cloudflared is not installed");
    });

    const exposure = await exposeCeremonyDisplay(
      {
        profileDir: profile,
        callerHasDisplay: false,
        confirmUrl: "https://trustysquire.ai/install?token=abc",
        tab: fakeShareTab(startLiveShare),
        onExpired: vi.fn(),
      },
      { platform: "linux" },
    );

    expect(exposure).toMatchObject({
      kind: "unshowable",
      reason: expect.stringMatching(/cloudflared is not installed/),
    });
  });

  it("reports unshowable when the ceremony tab provides no ShareGateway handle", async () => {
    const profile = await tempProfile();
    const exposure = await exposeCeremonyDisplay(
      {
        profileDir: profile,
        callerHasDisplay: false,
        confirmUrl: "https://trustysquire.ai/install?token=abc",
        tab: fakeShareTab(null),
        onExpired: vi.fn(),
      },
      { platform: "linux" },
    );

    expect(exposure).toMatchObject({
      kind: "unshowable",
      reason: expect.stringMatching(/ShareGateway/i),
    });
  });
});
