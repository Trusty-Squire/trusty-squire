import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateBehavioralMetrics,
  evaluateEnvironmentFlags,
  evaluateHardTells,
  evaluateObservationFootprint,
  extractHumanBaseline,
  loadHumanBaseline,
  saveHumanBaseline,
  scoreSubmission,
} from "../score.js";
import type {
  BehavioralTelemetryPayload,
  HostContext,
  PointerMoveSample,
  ProbeSubmission,
} from "../types.js";

function makeHostContext(overrides: Partial<HostContext> = {}): HostContext {
  return {
    platform: "linux",
    arch: "x64",
    nodeVersion: "v20.11.0",
    display: null,
    hasDisplay: false,
    runnerName: "test-runner",
    ...overrides,
  };
}

function buildHumanLikeBehavioral(): BehavioralTelemetryPayload {
  const moves: PointerMoveSample[] = [];

  // Helper to generate curved, decelerating Fitts-law approach to target (tx, ty)
  const addHumanApproach = (
    startX: number,
    startY: number,
    targetX: number,
    targetY: number,
    startT: number,
    durationMs: number,
    bowPx: number,
  ): number => {
    const steps = 20;
    const dx = targetX - startX;
    const dy = targetY - startY;
    const len = Math.hypot(dx, dy) || 1;
    const px = -dy / len;
    const py = dx / len;
    const cx = startX + dx * 0.5 + px * bowPx;
    const cy = startY + dy * 0.5 + py * bowPx;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      // Ease-out quintic/cubic progress so speed decelerates strongly near target
      const s = 1 - Math.pow(1 - u, 3);
      const omt = 1 - s;
      const x = omt * omt * startX + 2 * omt * s * cx + s * s * targetX;
      const y = omt * omt * startY + 2 * omt * s * cy + s * s * targetY;
      moves.push({
        t: startT + u * durationMs,
        x,
        y,
        isTrusted: true,
        coalescedCount: 1,
        buttons: 0,
      });
    }
    return startT + durationMs;
  };

  const t1Arrive = addHumanApproach(40, 40, 260, 180, 620, 340, 28);
  const t1Down = t1Arrive + 85;
  const t1Up = t1Down + 74;

  const t2Arrive = addHumanApproach(260, 180, 280, 310, 2100, 300, -22);
  const t2Down = t2Arrive + 95;
  const t2Up = t2Down + 82;

  const t3Arrive = addHumanApproach(280, 310, 310, 620, 4600, 380, 34);
  const t3Down = t3Arrive + 110;
  const t3Up = t3Down + 91;

  // Variable keystroke flights and holds across two fields
  const keyEvents: BehavioralTelemetryPayload["keyEvents"] = [];
  const inputEvents: BehavioralTelemetryPayload["inputEvents"] = [];
  const flights1 = [95, 142, 78, 188, 112, 64, 155, 102, 134, 88];
  const holds1 = [68, 84, 52, 96, 71, 63, 110, 77, 58, 89, 73];
  let kt = t1Up + 120;
  for (let i = 0; i < holds1.length; i++) {
    const slot = `k${(i % 7) + 1}`;
    keyEvents.push({
      type: "keydown",
      slot,
      t: kt,
      isTrusted: true,
      targetId: "full-name",
      isEraseKey: false,
      isSelectAll: false,
    });
    inputEvents.push({
      t: kt + 4,
      targetId: "full-name",
      inputType: "insertText",
      isTrusted: true,
      valueLength: i + 1,
      prevValueLength: i,
      clearedToEmpty: false,
      hadRecentEraseKey: false,
      hadRecentKeydown: true,
    });
    keyEvents.push({
      type: "keyup",
      slot,
      t: kt + holds1[i]!,
      isTrusted: true,
      targetId: "full-name",
      isEraseKey: false,
      isSelectAll: false,
    });
    if (i < flights1.length) kt += flights1[i]!;
  }

  return {
    pageLoadTs: 0,
    firstActionTs: 620,
    submitTs: t3Up + 100,
    pointerMoves: moves,
    pointerClicks: [
      {
        tDown: t1Down,
        tUp: t1Up,
        x: 260,
        y: 180,
        targetTag: "input",
        targetId: "full-name",
        isTrustedDown: true,
        isTrustedUp: true,
        inIframe: false,
      },
      {
        tDown: t2Down,
        tUp: t2Up,
        x: 280,
        y: 310,
        targetTag: "input",
        targetId: "email",
        isTrustedDown: true,
        isTrustedUp: true,
        inIframe: false,
      },
      {
        tDown: t3Down,
        tUp: t3Up,
        x: 310,
        y: 620,
        targetTag: "button",
        targetId: "submit-btn",
        isTrustedDown: true,
        isTrustedUp: true,
        inIframe: false,
      },
    ],
    keyEvents,
    inputEvents,
    scrollEvents: [
      { t: 3200, scrollY: 120, deltaY: 120, viaWheel: true, viaScrollKey: false, wheelTrusted: true },
      { t: 3380, scrollY: 260, deltaY: 140, viaWheel: true, viaScrollKey: false, wheelTrusted: true },
      { t: 3610, scrollY: 420, deltaY: 160, viaWheel: true, viaScrollKey: false, wheelTrusted: true },
    ],
    iframeInteraction: {
      attempted: true,
      focused: true,
      typedLength: 11,
      clicked: true,
      pointerTrusted: true,
      keyTrusted: true,
    },
  };
}

function buildBotLikeBehavioral(): BehavioralTelemetryPayload {
  return {
    pageLoadTs: 0,
    firstActionTs: 35,
    submitTs: 320,
    pointerMoves: [
      { t: 180, x: 310, y: 620, isTrusted: true, coalescedCount: 0, buttons: 0 },
    ],
    pointerClicks: [
      {
        tDown: 50,
        tUp: 51,
        x: 260,
        y: 180,
        targetTag: "input",
        targetId: "full-name",
        isTrustedDown: true,
        isTrustedUp: true,
        inIframe: false,
      },
      {
        tDown: 120,
        tUp: 121,
        x: 280,
        y: 310,
        targetTag: "input",
        targetId: "email",
        isTrustedDown: true,
        isTrustedUp: true,
        inIframe: false,
      },
      {
        tDown: 280,
        tUp: 281,
        x: 310,
        y: 620,
        targetTag: "button",
        targetId: "submit-btn",
        isTrustedDown: true,
        isTrustedUp: true,
        inIframe: false,
      },
    ],
    keyEvents: [],
    inputEvents: [
      {
        t: 55,
        targetId: "full-name",
        inputType: "insertText",
        isTrusted: true,
        valueLength: 11,
        prevValueLength: 0,
        clearedToEmpty: false,
        hadRecentEraseKey: false,
        hadRecentKeydown: false,
      },
      {
        t: 125,
        targetId: "email",
        inputType: "insertText",
        isTrusted: true,
        valueLength: 16,
        prevValueLength: 0,
        clearedToEmpty: false,
        hadRecentEraseKey: false,
        hadRecentKeydown: false,
      },
    ],
    scrollEvents: [
      { t: 200, scrollY: 520, deltaY: 520, viaWheel: false, viaScrollKey: false, wheelTrusted: null },
    ],
    iframeInteraction: {
      attempted: true,
      focused: true,
      typedLength: 11,
      clicked: true,
      pointerTrusted: true,
      keyTrusted: null,
    },
  };
}

function buildCleanSubmission(
  behavioral: BehavioralTelemetryPayload = buildHumanLikeBehavioral(),
): ProbeSubmission {
  return {
    sessionId: "test-session-1",
    submittedAt: "2026-11-28T00:00:00.000Z",
    protocol: {
      runtimeEnableTrap: {
        initial: {
          consoleDebugGetter: false,
          errorStackGetter: false,
          prepareStackTrace: false,
          triggered: false,
        },
        duringSession: {
          consoleDebugGetter: false,
          errorStackGetter: false,
          prepareStackTrace: false,
          triggered: false,
        },
        postInteraction: {
          consoleDebugGetter: false,
          errorStackGetter: false,
          prepareStackTrace: false,
          triggered: false,
        },
        triggered: false,
      },
      webdriver: {
        value: false,
        ownPropertyOnNavigator: false,
        prototypeDescriptorExists: true,
        prototypeGetterNative: true,
        prototypeGetterSnippet: "function get webdriver() { [native code] }",
      },
      automationGlobals: {
        matchedWindowKeys: [],
        matchedDocumentKeys: [],
        chromePresent: true,
        chromeRuntimePresent: true,
        chromeRuntimeIdPresent: false,
        chromeCsiPresent: true,
        chromeLoadTimesPresent: true,
        chromeRuntimeAnomaly: false,
      },
      nativeFunctionIntegrity: {
        checks: [
          {
            name: "Permissions.prototype.query",
            native: true,
            snippet: "function query() { [native code] }",
          },
        ],
        allNative: true,
      },
      workerConsistency: {
        available: true,
        error: null,
        main: {
          userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
          platform: "Linux x86_64",
          languages: ["en-US", "en"],
          hardwareConcurrency: 8,
          deviceMemory: 8,
          webdriver: false,
        },
        worker: {
          userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
          platform: "Linux x86_64",
          languages: ["en-US", "en"],
          hardwareConcurrency: 8,
          deviceMemory: 8,
          webdriver: false,
        },
        mismatches: [],
      },
    },
    environment: {
      webgl: {
        available: true,
        vendor: "Google Inc. (Intel)",
        renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics)",
        unmaskedVendor: "Google Inc. (Intel)",
        unmaskedRenderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics)",
        softwareRenderer: false,
        canvasReadable: true,
        canvasHash: "a1b2c3d4",
        webglPixelHash: "01020304",
      },
      windowGeometry: {
        outerWidth: 1280,
        outerHeight: 920,
        innerWidth: 1280,
        innerHeight: 830,
        screenWidth: 1920,
        screenHeight: 1080,
        availWidth: 1920,
        availHeight: 1040,
        screenX: 120,
        screenY: 80,
        devicePixelRatio: 1,
        chromeWidthDelta: 0,
        chromeHeightDelta: 90,
        zeroChrome: false,
        originZeroZero: false,
      },
      permissions: {
        clipboardRead: "prompt",
        clipboardWrite: "prompt",
        notifications: "prompt",
        geolocation: "prompt",
        preGrantedWithoutGesture: [],
      },
      browserSurface: {
        userAgent: "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36",
        headlessUa: false,
        pluginsLength: 5,
        mimeTypesLength: 2,
        pdfViewerEnabled: true,
        h264Support: "probably",
        aacSupport: "probably",
        intlTimeZone: "America/New_York",
        timezoneOffsetMinutes: 300,
        timezoneConsistent: true,
        languages: ["en-US", "en"],
      },
    },
    behavioral,
    observation: {
      focusBlurEvents: [],
      programmaticScrollJumps: 0,
      scrollBeforePointerCount: 0,
      domAttributeMutations: 0,
      unexpectedDataAttributes: [],
      focusBlurChurnCount: 0,
    },
  };
}

describe("shield hard-tell evaluator", () => {
  it("passes cleanly when no CDP or automation tells are present", () => {
    const clean = buildCleanSubmission();
    const findings = evaluateHardTells(clean.protocol);
    expect(findings.every((f) => f.severity === "pass")).toBe(true);
  });

  it("flags Runtime.enable, webdriver, automation globals, tampered toString, and worker mismatch", () => {
    const dirty = buildCleanSubmission();
    dirty.protocol.runtimeEnableTrap.duringSession.prepareStackTrace = true;
    dirty.protocol.runtimeEnableTrap.duringSession.triggered = true;
    dirty.protocol.runtimeEnableTrap.postInteraction.consoleDebugGetter = true;
    dirty.protocol.runtimeEnableTrap.postInteraction.triggered = true;
    dirty.protocol.runtimeEnableTrap.triggered = true;
    dirty.protocol.webdriver.value = true;
    dirty.protocol.automationGlobals.matchedWindowKeys = ["__playwright__binding__"];
    dirty.protocol.nativeFunctionIntegrity.checks = [
      { name: "Permissions.prototype.query", native: false, snippet: "() => patched" },
    ];
    dirty.protocol.nativeFunctionIntegrity.allNative = false;
    dirty.protocol.workerConsistency.mismatches = ["userAgent", "webdriver"];

    const findings = evaluateHardTells(dirty.protocol);
    expect(findings.filter((f) => f.severity === "fail").length).toBe(5);
    const trapFinding = findings.find((f) => f.id === "cdp-runtime-enable");
    expect(trapFinding?.evidence).toContain("mid-session");
    expect(trapFinding?.evidence).toContain("post-interaction");
  });

  it("fails when Navigator.prototype.webdriver is deleted on Chrome (stealth bypass)", () => {
    const deleted = buildCleanSubmission();
    deleted.protocol.webdriver = {
      value: undefined,
      ownPropertyOnNavigator: false,
      prototypeDescriptorExists: false,
      prototypeGetterNative: false,
      prototypeGetterSnippet: null,
    };
    const findings = evaluateHardTells(
      deleted.protocol,
      deleted.environment.browserSurface.userAgent,
    );
    const wd = findings.find((f) => f.id === "navigator-webdriver");
    expect(wd?.severity).toBe("fail");
    expect(wd?.evidence).toContain("missing/deleted on Chrome");
  });
});

describe("shield environment & observation evaluators", () => {
  it("flags SwiftShader with host context, zero chrome, and pre-granted clipboard permissions", () => {
    const sub = buildCleanSubmission();
    sub.environment.webgl.unmaskedRenderer = "Google SwiftShader";
    sub.environment.webgl.softwareRenderer = true;
    sub.environment.windowGeometry.zeroChrome = true;
    sub.environment.permissions.preGrantedWithoutGesture = ["clipboard-read", "clipboard-write"];

    const flags = evaluateEnvironmentFlags(sub.environment, makeHostContext({ hasDisplay: false }));
    const webgl = flags.find((f) => f.id === "webgl-renderer");
    expect(webgl?.severity).toBe("warn");
    expect(webgl?.hostContextSensitive).toBe(true);
    expect(webgl?.evidence).toContain("headless host");

    const geom = flags.find((f) => f.id === "window-geometry");
    expect(geom?.severity).toBe("fail");

    const perms = flags.find((f) => f.id === "pre-granted-permissions");
    expect(perms?.severity).toBe("fail");
    expect(perms?.evidence).toContain("clipboard-read");
  });

  it("scores pre-granted permissions as pass when empty, warn for geolocation-only, and fail for other sensitive permissions", () => {
    const hostContext = makeHostContext();

    // None pre-granted -> pass
    const clean = buildCleanSubmission();
    const cleanPerms = evaluateEnvironmentFlags(clean.environment, hostContext).find(
      (f) => f.id === "pre-granted-permissions",
    );
    expect(cleanPerms?.severity).toBe("pass");

    // Geolocation only -> informational warn (does not fail verdict)
    const geoOnly = buildCleanSubmission();
    geoOnly.environment.permissions.geolocation = "granted";
    geoOnly.environment.permissions.preGrantedWithoutGesture = ["geolocation"];
    const geoPerms = evaluateEnvironmentFlags(geoOnly.environment, hostContext).find(
      (f) => f.id === "pre-granted-permissions",
    );
    expect(geoPerms?.severity).toBe("warn");
    expect(geoPerms?.evidence).toContain("geolocation");
    const geoScorecard = scoreSubmission(geoOnly, { hostContext });
    expect(geoScorecard.environmentFailures).toBe(0);
    expect(geoScorecard.environmentWarnings).toBe(1);
    expect(geoScorecard.verdict).toBe("clean");

    // Notifications pre-granted -> fail
    const notif = buildCleanSubmission();
    notif.environment.permissions.notifications = "granted";
    notif.environment.permissions.preGrantedWithoutGesture = ["notifications"];
    const notifPerms = evaluateEnvironmentFlags(notif.environment, hostContext).find(
      (f) => f.id === "pre-granted-permissions",
    );
    expect(notifPerms?.severity).toBe("fail");
    expect(notifPerms?.evidence).toContain("notifications");

    // Combined clipboard-read + geolocation -> still fail
    const combined = buildCleanSubmission();
    combined.environment.permissions.clipboardRead = "granted";
    combined.environment.permissions.geolocation = "granted";
    combined.environment.permissions.preGrantedWithoutGesture = ["clipboard-read", "geolocation"];
    const combinedPerms = evaluateEnvironmentFlags(combined.environment, hostContext).find(
      (f) => f.id === "pre-granted-permissions",
    );
    expect(combinedPerms?.severity).toBe("fail");
    expect(combinedPerms?.evidence).toContain("clipboard-read");
    expect(combinedPerms?.evidence).toContain("geolocation");
    const combinedScorecard = scoreSubmission(combined, { hostContext });
    expect(combinedScorecard.environmentFailures).toBe(1);
    expect(combinedScorecard.verdict).toBe("suspicious");
  });

  it("flags programmatic scroll before pointer and injected DOM attributes", () => {
    const flags = evaluateObservationFootprint({
      focusBlurEvents: [],
      programmaticScrollJumps: 2,
      scrollBeforePointerCount: 1,
      domAttributeMutations: 3,
      unexpectedDataAttributes: ["data-pw-temp"],
      focusBlurChurnCount: 8,
    });
    expect(flags.find((f) => f.id === "programmatic-scroll-before-pointer")?.severity).toBe("fail");
    expect(flags.find((f) => f.id === "dom-observation-artifacts")?.severity).toBe("fail");
    expect(flags.find((f) => f.id === "focus-blur-churn")?.severity).toBe("warn");
  });
});

describe("shield behavioral scorer", () => {
  it("scores a synthetic human-like trace as clean (>= 90)", () => {
    const result = evaluateBehavioralMetrics(buildHumanLikeBehavioral());
    expect(result.score).toBeGreaterThanOrEqual(90);
    expect(result.summary.pointerTeleportRatio).toBe(0);
    expect(result.summary.pointerCurvatureMedian).toBeGreaterThan(0.03);
    expect(result.summary.pointerApproachDecelRatio).toBeLessThan(0.7);
    expect(result.summary.clickHoldMedianMs).toBeGreaterThan(60);
    expect(result.summary.keyFlightCv).toBeGreaterThan(0.2);
    expect(result.summary.keyHoldMedianMs).toBeGreaterThan(50);

    const scorecard = scoreSubmission(buildCleanSubmission(), {
      hostContext: makeHostContext({ runnerName: "synthetic-human" }),
    });
    expect(scorecard.verdict).toBe("clean");
    expect(scorecard.hardTellsFailed).toBe(0);
  });

  it("fails loudly on a teleport + programmatic fill bot trace", () => {
    const result = evaluateBehavioralMetrics(buildBotLikeBehavioral());
    expect(result.score).toBeLessThan(30);
    expect(result.summary.pointerTeleportRatio).toBe(1);
    expect(result.summary.programmaticInputCount).toBe(2);
    expect(result.summary.clickHoldMedianMs).toBe(1);
    expect(result.summary.programmaticScrollRatio).toBe(1);

    const scorecard = scoreSubmission(buildCleanSubmission(buildBotLikeBehavioral()), {
      hostContext: makeHostContext({ runnerName: "synthetic-bot" }),
    });
    expect(scorecard.verdict).toBe("detected-behavioral");
  });

  it("catches constant per-field typing delay (low within-field CV)", () => {
    const beh = buildHumanLikeBehavioral();
    beh.keyEvents = [];
    let t = 1000;
    for (let i = 0; i < 12; i++) {
      const slot = `k${(i % 5) + 1}`;
      beh.keyEvents.push({
        type: "keydown",
        slot,
        t,
        isTrusted: true,
        targetId: "full-name",
        isEraseKey: false,
        isSelectAll: false,
      });
      beh.keyEvents.push({
        type: "keyup",
        slot,
        t: t + 2,
        isTrusted: true,
        targetId: "full-name",
        isEraseKey: false,
        isSelectAll: false,
      });
      t += 20;
    }

    const result = evaluateBehavioralMetrics(beh);
    const flightMetric = result.metrics.find((m) => m.id === "key-flight-variance");
    const holdMetric = result.metrics.find((m) => m.id === "key-hold-duration");
    expect(flightMetric?.severity).toBe("fail");
    expect(holdMetric?.severity).toBe("fail");
  });

  it("warns when iframe verification is skipped and treats scrollbar/focus scrolls as authentic", () => {
    const beh = buildHumanLikeBehavioral();
    beh.iframeInteraction.attempted = false;
    beh.scrollEvents = [
      {
        t: 3100,
        scrollY: 180,
        deltaY: 180,
        viaWheel: false,
        viaScrollKey: false,
        viaScrollbarDrag: true,
        viaFocusScroll: false,
        wheelTrusted: null,
      },
      {
        t: 3500,
        scrollY: 360,
        deltaY: 180,
        viaWheel: false,
        viaScrollKey: false,
        viaScrollbarDrag: false,
        viaFocusScroll: true,
        wheelTrusted: null,
      },
    ];
    const result = evaluateBehavioralMetrics(beh);
    expect(result.metrics.find((m) => m.id === "iframe-interaction")?.severity).toBe("warn");
    expect(result.summary.programmaticScrollRatio).toBe(0);
    expect(result.metrics.find((m) => m.id === "scroll-authenticity")?.severity).toBe("pass");
  });

  it("penalizes untrusted iframe events once (not twice across input and iframe metrics)", () => {
    const beh = buildHumanLikeBehavioral();
    beh.iframeInteraction.pointerTrusted = false;
    beh.pointerClicks.push({
      tDown: 4000,
      tUp: 4070,
      x: 50,
      y: 40,
      targetTag: "button",
      targetId: "iframe-confirm",
      isTrustedDown: false,
      isTrustedUp: false,
      inIframe: true,
    });
    const result = evaluateBehavioralMetrics(beh);
    expect(result.metrics.find((m) => m.id === "programmatic-input")?.penalty).toBe(0);
    expect(result.metrics.find((m) => m.id === "iframe-interaction")?.severity).toBe("fail");
    expect(result.metrics.find((m) => m.id === "iframe-interaction")?.penalty).toBe(6);
  });
});

describe("human baseline extraction & persistence", () => {
  it("saves and reloads strictly anonymous numeric metrics with zero PII", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shield-baseline-test-"));
    try {
      const filePath = join(dir, "baseline.json");
      const sub = buildCleanSubmission();
      const baseline = extractHumanBaseline(sub, makeHostContext({ runnerName: "human-chrome" }));
      await saveHumanBaseline(filePath, baseline);

      const rawText = await readFile(filePath, "utf8");
      expect(rawText).not.toContain("example.com");
      expect(rawText).not.toContain("Alex");

      const loaded = await loadHumanBaseline(filePath);
      expect(loaded.version).toBe(1);
      expect(loaded.hardTellsPassed).toBe(true);
      expect(loaded.metrics.clickHoldMedianMs).toBeGreaterThan(50);

      // Using the loaded baseline works end-to-end in scoreSubmission and tightens click hold above default
      const sc = scoreSubmission(sub, {
        hostContext: makeHostContext({ runnerName: "compared" }),
        baseline: loaded,
      });
      expect(sc.baselineSource).toBe("human-baseline");
      expect(sc.verdict).toBe("clean");
      const clickHoldMetric = sc.behavioralMetrics.find((m) => m.id === "click-hold-duration");
      expect(clickHoldMetric?.referenceRange).toContain("45.1ms");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to load a tainted baseline recorded with failed hard tells", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shield-tainted-baseline-"));
    try {
      const filePath = join(dir, "tainted.json");
      const sub = buildCleanSubmission();
      sub.protocol.webdriver.value = true;
      const tainted = extractHumanBaseline(sub, makeHostContext({ runnerName: "bot" }));
      expect(tainted.hardTellsPassed).toBe(false);
      await saveHumanBaseline(filePath, tainted);

      await expect(loadHumanBaseline(filePath)).rejects.toThrow(/tainted baseline/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
