// Tests the BrowserController humanization toggle. We don't drive a
// real Chromium here — that's slow and flaky in CI — instead we verify
// the configuration plumbing and the fast-path behavior. The actual
// timing characteristics (bezier mouse, variable typing) are covered
// by end-to-end signup tests against real services.

import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import {
  BrowserController,
  DRIVE_DISPATCH_PACING,
  TOOL_DISPATCH_PACING,
  captureOwnedChromeProcessTreeProof,
  fittsBezierProgress,
  ownedChromeProcessTreeState,
  signalOwnedChromeProcessTree,
  splitWheelDelta,
  typedInputMatchesExpected,
} from "../browser.js";
import { closeProfileWithProof } from "../profile.js";
import type { BrowserDriver } from "../driver/types.js";

// Contract C (apps/mcp/src/bot/driver/types.ts): `BrowserController` must stay
// assignable to the frozen seven-verb + observe driver surface. A renamed verb
// or a drifted signature makes the conditional type below the literal `false`,
// which fails `Expect<...>` and breaks typecheck — that is the whole point of
// the contract. This is a compile-time assertion only; nothing runs.
type Expect<T extends true> = T;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _BrowserControllerSatisfiesBrowserDriver = Expect<
  BrowserController extends BrowserDriver ? true : false
>;

describe("BrowserController humanize option", () => {
  it("defaults humanize to true", () => {
    // The default — match production where we want to pass anti-bot
    // scoring.
    const browser = new BrowserController();
    // humanize is private but we test the observable: instances
    // constructed with no opts should be considered humanized.
    expect((browser as unknown as { humanize: boolean }).humanize).toBe(true);
  });

  it("respects explicit humanize: false", () => {
    // Tests should opt out so they don't wait 800-2000ms after every
    // goto() and 80-300ms before every click.
    const browser = new BrowserController({ humanize: false });
    expect((browser as unknown as { humanize: boolean }).humanize).toBe(false);
  });

  it("respects explicit humanize: true", () => {
    const browser = new BrowserController({ humanize: true });
    expect((browser as unknown as { humanize: boolean }).humanize).toBe(true);
  });

  it("initializes a tracked mouse position so successive clicks form a path", () => {
    // The bezier-path mouse simulation needs a starting position. We
    // seed it at (100, 100) rather than (0, 0) because (0, 0) is the
    // exact corner of the viewport and a scorer could plausibly key
    // off "mouse starts at origin" as a tell.
    const browser = new BrowserController();
    expect((browser as unknown as { mouseX: number; mouseY: number }).mouseX).toBe(100);
    expect((browser as unknown as { mouseX: number; mouseY: number }).mouseY).toBe(100);
  });

  it("starts the operator process lifetime only when its marker is requested", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const browser = new BrowserController({ humanize: false });
      now.mockReturnValue(2_000);

      const marker = browser.operatorBrowserMarker();

      expect(marker).toMatch(/^[0-9a-f-]{36}$/);
      expect(browser.operatorBrowserMarker()).toBe(marker);
    } finally {
      now.mockRestore();
    }
  });
});

describe("self-managed Chrome process ownership", () => {
  const identity = {
    host: "test-host",
    pid: 4_242,
    start_time: "12345",
    user_data_dir: "/tmp/operator-profile",
  };

  it("signals the identity-proven detached process group, including renderers", () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    expect(
      signalOwnedChromeProcessTree(identity, true, "SIGKILL", {
        platform: "linux",
        profileMatches: () => true,
        memberState: () => "matching",
        processGroupId: () => 4_242,
        kill: (pid, signal) => killed.push({ pid, signal }),
      }),
    ).toBe(true);
    expect(killed).toEqual([{ pid: -4_242, signal: "SIGKILL" }]);
  });

  it("will not signal a PID whose profile identity has changed", () => {
    const kill = vi.fn();
    expect(
      signalOwnedChromeProcessTree(identity, true, "SIGKILL", {
        platform: "linux",
        profileMatches: () => false,
        kill,
      }),
    ).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it("walks the profile-rooted tree for the non-detached headless fallback", () => {
    const killed: number[] = [];
    signalOwnedChromeProcessTree(identity, false, "SIGTERM", {
      platform: "linux",
      profileMatches: () => true,
      processTreePids: () => [4_242, 4_243, 4_244],
      readBirthIdentity: (pid) => ({ pid, start_time: String(pid) }),
      memberState: () => "matching",
      kill: (pid) => killed.push(pid),
    });
    expect(killed).toEqual([4_244, 4_243, 4_242]);
  });

  it("keeps process-group ownership after the Chrome root exits", () => {
    const proof = captureOwnedChromeProcessTreeProof(identity, true, {
      platform: "linux",
      profileMatches: () => true,
      processTreePids: () => [4_242, 4_243],
      readBirthIdentity: (pid) => ({ pid, start_time: String(pid) }),
    });
    if (proof === null) throw new Error("expected process-tree proof");
    const kill = vi.fn();

    expect(
      ownedChromeProcessTreeState(proof, {
        platform: "linux",
        profileMatches: () => false,
        memberState: (member) => (member.pid === 4_243 ? "matching" : "stale"),
      }),
    ).toBe("matching");
    expect(
      signalOwnedChromeProcessTree(identity, true, "SIGKILL", {
        platform: "linux",
        profileMatches: () => false,
        proof,
        memberState: (member) => (member.pid === 4_243 ? "matching" : "stale"),
        processGroupId: () => 4_242,
        kill,
      }),
    ).toBe(true);
    expect(kill).toHaveBeenCalledWith(-4_242, "SIGKILL");
  });

  it("refuses a reused process group after every proven member exits", () => {
    const proof = captureOwnedChromeProcessTreeProof(identity, true, {
      platform: "linux",
      profileMatches: () => true,
      processTreePids: () => [4_242, 4_243],
      readBirthIdentity: (pid) => ({ pid, start_time: String(pid) }),
    });
    if (proof === null) throw new Error("expected process-tree proof");
    const kill = vi.fn();

    expect(
      signalOwnedChromeProcessTree(identity, true, "SIGKILL", {
        platform: "linux",
        profileMatches: () => false,
        proof,
        memberState: () => "stale",
        processGroupId: () => 4_242,
        kill,
      }),
    ).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it("does not report closed while an owned process-group member survives", async () => {
    const proof = captureOwnedChromeProcessTreeProof(identity, true, {
      platform: "linux",
      profileMatches: () => true,
    });
    if (proof === null) throw new Error("expected process-tree proof");
    let rootMatches = true;
    let groupExists = true;
    const killed: NodeJS.Signals[] = [];

    await expect(
      closeProfileWithProof({
        profileDir: identity.user_data_dir,
        identity,
        close: async () => {
          signalOwnedChromeProcessTree(identity, true, "SIGTERM", {
            platform: "linux",
            proof,
            memberState: () => "matching",
            processGroupId: () => 4_242,
            kill: (_pid, signal) => killed.push(signal),
          });
          rootMatches = false;
        },
        forceClose: () => {
          signalOwnedChromeProcessTree(identity, true, "SIGKILL", {
            platform: "linux",
            proof,
            memberState: () => "matching",
            processGroupId: () => 4_242,
            kill: (_pid, signal) => killed.push(signal),
          });
          groupExists = false;
        },
        identityState: () =>
          ownedChromeProcessTreeState(proof, {
            platform: "linux",
            profileMatches: () => rootMatches,
            memberState: () => (groupExists ? "matching" : "stale"),
          }),
        proofTimeoutMs: 1,
        pollMs: 1,
      }),
    ).resolves.toBe("force_closed_unproven");
    expect(killed).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("keeps fallback descendant ownership after the profile root exits", () => {
    const proof = captureOwnedChromeProcessTreeProof(identity, false, {
      platform: "linux",
      profileMatches: () => true,
      processTreePids: () => [4_242, 4_243, 4_244],
      readBirthIdentity: (pid) => ({ pid, start_time: String(pid) }),
    });
    if (proof === null) throw new Error("expected process-tree proof");
    const killed: number[] = [];

    expect(
      signalOwnedChromeProcessTree(identity, false, "SIGKILL", {
        platform: "linux",
        profileMatches: () => false,
        proof,
        memberState: (member) => (member.pid === 4_244 ? "matching" : "stale"),
        kill: (pid) => killed.push(pid),
      }),
    ).toBe(true);
    expect(killed).toEqual([4_244]);
  });
});

describe("Plan 4 dispatch pacing, Fitts Bezier deceleration, wheel chunking, and typing match", () => {
  it("configures tool-mode click press-and-hold while keeping drive pacing fast", () => {
    expect(TOOL_DISPATCH_PACING.bezier).toBe(true);
    expect(TOOL_DISPATCH_PACING.hoverMs).toEqual([80, 300]);
    expect(TOOL_DISPATCH_PACING.clickHoldMs).toEqual([45, 95]);

    expect(DRIVE_DISPATCH_PACING.bezier).toBe(false);
    expect(DRIVE_DISPATCH_PACING.hoverMs).toEqual([0, 0]);
    expect(DRIVE_DISPATCH_PACING.clickHoldMs).toEqual([0, 0]);
    expect(DRIVE_DISPATCH_PACING.keyDelayMs).toEqual([20, 20]);
  });

  it("produces monotonic ease-in-out Fitts progress with terminal deceleration <= 0.85", () => {
    expect(fittsBezierProgress(0)).toBe(0);
    expect(fittsBezierProgress(1)).toBe(1);
    let prev = 0;
    for (let i = 1; i <= 20; i++) {
      const next = fittsBezierProgress(i / 20);
      expect(next).toBeGreaterThanOrEqual(prev);
      prev = next;
    }
    const midVel = (fittsBezierProgress(0.75) - fittsBezierProgress(0.25)) / 0.5;
    const endVel = (1 - fittsBezierProgress(0.75)) / 0.25;
    expect(endVel / midVel).toBeLessThanOrEqual(0.85);
  });

  it("bezierMouseTo decelerates into target and updates tracked mouse coordinates", async () => {
    const browser = new BrowserController({ humanize: true });
    let clockMs = 0;
    const samples: Array<{ x: number; y: number; t: number }> = [];
    const fakePage = {
      mouse: {
        move: vi.fn(async (x: number, y: number) => {
          samples.push({ x, y, t: clockMs });
        }),
      },
    } as unknown as Page;
    vi.spyOn(browser, "sleep").mockImplementation(async (ms: number) => {
      clockMs += ms;
    });

    await browser.bezierMouseTo(580, 420, fakePage);

    expect(samples.length).toBeGreaterThanOrEqual(14);
    const last = samples[samples.length - 1]!;
    expect(last.x).toBeCloseTo(580, 6);
    expect(last.y).toBeCloseTo(420, 6);
    expect(browser.mouseX).toBeCloseTo(580, 6);
    expect(browser.mouseY).toBeCloseTo(420, 6);

    const startT = samples[0]!.t;
    const totalDur = last.t - startT;
    const t25 = startT + totalDur * 0.25;
    const t75 = startT + totalDur * 0.75;
    let midDist = 0;
    let midTime = 0;
    let endDist = 0;
    let endTime = 0;
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1]!;
      const b = samples[i]!;
      const dt = b.t - a.t;
      if (dt <= 0) continue;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      const midPtT = (a.t + b.t) / 2;
      if (midPtT >= t25 && midPtT < t75) {
        midDist += d;
        midTime += dt;
      } else if (midPtT >= t75) {
        endDist += d;
        endTime += dt;
      }
    }
    const ratio = endDist / endTime / (midDist / midTime);
    expect(ratio).toBeLessThanOrEqual(0.85);
  });

  it("splitWheelDelta preserves exact signed total across chunks", () => {
    for (const delta of [600, -560, 123, -17, 0]) {
      const parts = splitWheelDelta(delta, 4);
      const sum = parts.reduce((acc, v) => acc + v, 0);
      expect(sum).toBe(delta);
      if (delta > 0) expect(parts.every((p) => p >= 0)).toBe(true);
      if (delta < 0) expect(parts.every((p) => p <= 0)).toBe(true);
    }
  });

  it("typedInputMatchesExpected accepts exact or formatter-transformed text and rejects drift", () => {
    expect(typedInputMatchesExpected("alex@example.com", "alex@example.com")).toBe(true);
    expect(typedInputMatchesExpected("(555) 123-4567", "5551234567")).toBe(true);
    expect(typedInputMatchesExpected("+1 (555) 123-4567", "5551234567")).toBe(true);
    expect(typedInputMatchesExpected("+1 555-123-4567", "5551234567")).toBe(true);
    expect(typedInputMatchesExpected("AB12CD", "ab12cd")).toBe(true);
    expect(typedInputMatchesExpected("$42.50", "42.50")).toBe(true);
    expect(typedInputMatchesExpected("", "")).toBe(true);
    expect(typedInputMatchesExpected("old@example.comalex@example.com", "alex@example.com")).toBe(
      false,
    );
    expect(typedInputMatchesExpected("99988877775551234567", "5551234567")).toBe(false);
    expect(typedInputMatchesExpected("lex@example.com", "alex@example.com")).toBe(false);
    expect(typedInputMatchesExpected("", "alex@example.com")).toBe(false);
  });
});
