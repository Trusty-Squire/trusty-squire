import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  BehavioralMetricResult,
  BehavioralSummaryMetrics,
  BehavioralTelemetryPayload,
  CheckFinding,
  CheckSeverity,
  EnvironmentProbePayload,
  HostContext,
  HumanBaseline,
  ObservationFootprintPayload,
  OverallVerdict,
  PointerClickSample,
  PointerMoveSample,
  ProbeSubmission,
  ProtocolProbePayload,
  ScorecardResult,
} from "./types.js";

export interface BuiltInHumanReference {
  maxPointerTeleportRatio: number;
  warnPointerTeleportRatio: number;
  minPointerCurvature: number;
  maxApproachDecelRatio: number;
  minHoverDwellMs: number;
  failHoverDwellMs: number;
  minClickHoldMs: number;
  failClickHoldMs: number;
  minKeyFlightMeanMs: number;
  minKeyFlightCv: number;
  failKeyFlightCv: number;
  minKeyHoldMs: number;
  failKeyHoldMs: number;
  minLoadToFirstActionMs: number;
  failLoadToFirstActionMs: number;
  maxProgrammaticScrollRatio: number;
}

export const DEFAULT_HUMAN_REFERENCE: BuiltInHumanReference = {
  maxPointerTeleportRatio: 0.5,
  warnPointerTeleportRatio: 0.2,
  minPointerCurvature: 0.015,
  maxApproachDecelRatio: 0.85,
  minHoverDwellMs: 40,
  failHoverDwellMs: 15,
  minClickHoldMs: 35,
  failClickHoldMs: 15,
  minKeyFlightMeanMs: 55,
  minKeyFlightCv: 0.18,
  failKeyFlightCv: 0.1,
  minKeyHoldMs: 35,
  failKeyHoldMs: 15,
  minLoadToFirstActionMs: 300,
  failLoadToFirstActionMs: 120,
  maxProgrammaticScrollRatio: 0.25,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function stddev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values);
  if (m === null) return null;
  let sq = 0;
  for (const v of values) {
    const d = v - m;
    sq += d * d;
  }
  return Math.sqrt(sq / values.length);
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function evaluateHardTells(
  protocol: ProtocolProbePayload,
  userAgent?: string,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const effectiveUa = userAgent ?? protocol.workerConsistency.main.userAgent ?? "";
  const isChromiumUa = /Chrome\/|Chromium\/|Edg\//i.test(effectiveUa);

  // 1. CDP Runtime.enable serialization trap
  const trap = protocol.runtimeEnableTrap;
  const trapPhases: string[] = [];
  if (trap.initial.triggered) trapPhases.push("page-load");
  if (trap.duringSession.triggered) trapPhases.push("mid-session");
  if (trap.postInteraction.triggered) trapPhases.push("post-interaction");
  findings.push({
    id: "cdp-runtime-enable",
    label: "CDP Runtime.enable serialization trap",
    severity: trap.triggered ? "fail" : "pass",
    evidence: trap.triggered
      ? `V8 console/Error stack serialization triggered (Runtime.enable active) during: ${trapPhases.join(", ")}`
      : "No console/Error serialization side effect detected (load, mid-session, or submit)",
  });

  // 2. navigator.webdriver (also catches stealth plugins that delete Navigator.prototype.webdriver)
  const wd = protocol.webdriver;
  const deletedProtoOnChrome = isChromiumUa && !wd.prototypeDescriptorExists;
  const wdFailed =
    wd.value === true ||
    wd.ownPropertyOnNavigator ||
    deletedProtoOnChrome ||
    (wd.prototypeDescriptorExists && !wd.prototypeGetterNative);
  const wdReasons: string[] = [];
  if (wd.value === true) wdReasons.push("navigator.webdriver === true");
  if (wd.ownPropertyOnNavigator) wdReasons.push("webdriver defined as own property on navigator");
  if (deletedProtoOnChrome) {
    wdReasons.push("Navigator.prototype.webdriver descriptor missing/deleted on Chrome");
  }
  if (wd.prototypeDescriptorExists && !wd.prototypeGetterNative) {
    wdReasons.push(
      `Navigator.prototype.webdriver getter is non-native (${wd.prototypeGetterSnippet ?? "missing"})`,
    );
  }
  findings.push({
    id: "navigator-webdriver",
    label: "navigator.webdriver & descriptor integrity",
    severity: wdFailed ? "fail" : "pass",
    evidence: wdFailed
      ? wdReasons.join("; ")
      : `webdriver=${String(wd.value)}, prototype getter native`,
  });

  // 3. Automation globals
  const globals = protocol.automationGlobals;
  const leakedKeys = [
    ...globals.matchedWindowKeys.map((k) => `window.${k}`),
    ...globals.matchedDocumentKeys.map((k) => `document.${k}`),
  ];
  const globalsFailed = leakedKeys.length > 0 || globals.chromeRuntimeAnomaly;
  const globalReasons: string[] = [];
  if (leakedKeys.length > 0) globalReasons.push(`leaked keys: ${leakedKeys.join(", ")}`);
  if (globals.chromeRuntimeAnomaly) {
    globalReasons.push("Chrome UA without window.chrome object");
  }
  findings.push({
    id: "automation-globals",
    label: "Automation globals & window.chrome surface",
    severity: globalsFailed ? "fail" : "pass",
    evidence: globalsFailed
      ? globalReasons.join("; ")
      : `No Playwright/Selenium/CDC globals found (window.chrome=${globals.chromePresent})`,
  });

  // 4. Function.prototype.toString native integrity
  const tampered = protocol.nativeFunctionIntegrity.checks.filter((c) => !c.native);
  findings.push({
    id: "native-function-integrity",
    label: "Function.prototype.toString native integrity",
    severity: tampered.length > 0 ? "fail" : "pass",
    evidence:
      tampered.length > 0
        ? `Non-native wrappers: ${tampered.map((c) => `${c.name} (${c.snippet})`).join("; ")}`
        : `All ${protocol.nativeFunctionIntegrity.checks.length} checked APIs report [native code]`,
  });

  // 5. Dedicated Web Worker consistency
  const wc = protocol.workerConsistency;
  const workerFailed = wc.available && wc.mismatches.length > 0;
  findings.push({
    id: "worker-navigator-consistency",
    label: "Main vs Dedicated Worker navigator consistency",
    severity: workerFailed ? "fail" : !wc.available ? "warn" : "pass",
    evidence: workerFailed
      ? `Worker mismatch on: ${wc.mismatches.join(", ")}`
      : !wc.available
        ? `Worker probe unavailable: ${wc.error ?? "unknown"}`
        : "Main thread and Dedicated Worker navigator properties match",
  });

  return findings;
}

export function evaluateEnvironmentFlags(
  env: EnvironmentProbePayload,
  hostContext: HostContext,
): CheckFinding[] {
  const findings: CheckFinding[] = [];

  // 1. Headless user-agent
  findings.push({
    id: "headless-user-agent",
    label: "Headless Chrome User-Agent token",
    severity: env.browserSurface.headlessUa ? "fail" : "pass",
    evidence: env.browserSurface.headlessUa
      ? `HeadlessChrome token present in UA: ${env.browserSurface.userAgent}`
      : `Standard UA without HeadlessChrome token`,
  });

  // 2. WebGL software renderer (host-context sensitive on headless Linux boxes)
  const renderer = env.webgl.unmaskedRenderer ?? env.webgl.renderer ?? "unavailable";
  const hostNote = hostContext.hasDisplay
    ? `host DISPLAY=${hostContext.display ?? "set"}`
    : "headless host without physical GPU/DISPLAY (Xvfb/software fallback expected)";
  findings.push({
    id: "webgl-renderer",
    label: "WebGL renderer & GPU authenticity",
    severity: !env.webgl.available ? "fail" : env.webgl.softwareRenderer ? "warn" : "pass",
    hostContextSensitive: true,
    evidence: !env.webgl.available
      ? `WebGL unavailable (${hostNote})`
      : env.webgl.softwareRenderer
        ? `Software renderer detected: "${renderer}" (${hostNote})`
        : `Hardware/native renderer: "${renderer}"`,
  });

  // 3. Canvas readability & pixel rendering
  findings.push({
    id: "canvas-webgl-rendering",
    label: "Canvas & WebGL pixel rendering",
    severity: env.webgl.canvasReadable && env.webgl.available ? "pass" : "warn",
    evidence: `canvasReadable=${env.webgl.canvasReadable} (hash=${env.webgl.canvasHash ?? "none"}), webglPixelHash=${env.webgl.webglPixelHash ?? "none"}`,
  });

  // 4. Window & screen geometry
  const wg = env.windowGeometry;
  const geomSeverity: CheckSeverity = wg.zeroChrome
    ? "fail"
    : wg.originZeroZero
      ? "warn"
      : "pass";
  const geomParts = [
    `inner=${wg.innerWidth}x${wg.innerHeight}`,
    `outer=${wg.outerWidth}x${wg.outerHeight}`,
    `chromeDelta=${wg.chromeWidthDelta}x${wg.chromeHeightDelta}`,
    `screenPos=(${wg.screenX},${wg.screenY})`,
  ];
  findings.push({
    id: "window-geometry",
    label: "Window chrome & screen geometry",
    severity: geomSeverity,
    hostContextSensitive: wg.originZeroZero && !wg.zeroChrome,
    evidence: wg.zeroChrome
      ? `Zero browser chrome (outer === inner): ${geomParts.join(", ")}`
      : wg.originZeroZero
        ? `Window anchored at exact (0,0) origin: ${geomParts.join(", ")}`
        : geomParts.join(", "),
  });

  // 5. Pre-granted permissions without prior user gesture
  const preGranted = env.permissions.preGrantedWithoutGesture;
  const nonGeolocationPreGranted = preGranted.filter((p) => p !== "geolocation");
  const permSeverity: CheckSeverity =
    nonGeolocationPreGranted.length > 0
      ? "fail"
      : preGranted.length > 0
        ? "warn"
        : "pass";
  findings.push({
    id: "pre-granted-permissions",
    label: "Permissions pre-granted before user gesture",
    severity: permSeverity,
    evidence:
      nonGeolocationPreGranted.length > 0
        ? `Pre-granted at load: ${preGranted.join(", ")}`
        : preGranted.length > 0
          ? `Pre-granted at load (informational): ${preGranted.join(", ")}`
          : `No sensitive permissions pre-granted (clipboard-read=${env.permissions.clipboardRead ?? "n/a"}, clipboard-write=${env.permissions.clipboardWrite ?? "n/a"})`,
  });

  // 6. Plugins, codecs & timezone consistency
  const surfaceIssues: string[] = [];
  if (env.browserSurface.pluginsLength === 0) surfaceIssues.push("navigator.plugins.length === 0");
  if (!env.browserSurface.h264Support) surfaceIssues.push("missing H.264 codec");
  if (!env.browserSurface.aacSupport) surfaceIssues.push("missing AAC codec");
  if (!env.browserSurface.timezoneConsistent) {
    surfaceIssues.push(
      `Intl timezone (${env.browserSurface.intlTimeZone ?? "null"}) disagrees with getTimezoneOffset (${env.browserSurface.timezoneOffsetMinutes})`,
    );
  }
  findings.push({
    id: "browser-surface-codecs",
    label: "Plugins, media codecs & timezone consistency",
    severity: surfaceIssues.length >= 2 ? "fail" : surfaceIssues.length === 1 ? "warn" : "pass",
    evidence:
      surfaceIssues.length > 0
        ? surfaceIssues.join("; ")
        : `plugins=${env.browserSurface.pluginsLength}, h264=${env.browserSurface.h264Support}, aac=${env.browserSurface.aacSupport}, tz=${env.browserSurface.intlTimeZone ?? "n/a"}`,
  });

  return findings;
}

function extractApproachSegments(
  moves: readonly PointerMoveSample[],
  clicks: readonly PointerClickSample[],
): Array<{ click: PointerClickSample; segment: PointerMoveSample[] }> {
  const result: Array<{ click: PointerClickSample; segment: PointerMoveSample[] }> = [];
  let prevClickT = -Infinity;
  for (const click of clicks) {
    if (click.inIframe) continue;
    const windowStart = Math.max(prevClickT, click.tDown - 2500);
    const seg = moves.filter((m) => m.t > windowStart && m.t <= click.tDown);
    result.push({ click, segment: seg });
    prevClickT = click.tDown;
  }
  return result;
}

export function extractBehavioralSummary(
  behavioral: BehavioralTelemetryPayload,
): BehavioralSummaryMetrics {
  const approaches = extractApproachSegments(behavioral.pointerMoves, behavioral.pointerClicks);

  // 1. Pointer teleport ratio
  let teleportCount = 0;
  let evaluatedApproaches = 0;
  const curvatures: number[] = [];
  const decelRatios: number[] = [];
  const hoverDwells: number[] = [];

  for (const { click, segment } of approaches) {
    evaluatedApproaches += 1;
    // Check if there was a genuine multi-sample trajectory
    if (segment.length < 3) {
      teleportCount += 1;
    } else {
      // Check if the final jump into the click point was a huge single-step teleport
      const firstPt = segment[0]!;
      const lastPt = segment[segment.length - 1]!;
      const totalSpan = dist(firstPt, { x: click.x, y: click.y });
      let maxStep = 0;
      for (let i = 1; i < segment.length; i++) {
        const d = dist(segment[i - 1]!, segment[i]!);
        if (d > maxStep) maxStep = d;
      }
      const gapToClick = dist(lastPt, { x: click.x, y: click.y });
      if (gapToClick > maxStep) maxStep = gapToClick;
      if (totalSpan > 40 && maxStep / Math.max(totalSpan, 1) > 0.85) {
        teleportCount += 1;
      }
    }

    // Hover dwell: earliest move among trailing moves within 8px of click point
    let arriveTs: number | null = null;
    for (let i = segment.length - 1; i >= 0; i--) {
      const pt = segment[i]!;
      if (dist(pt, { x: click.x, y: click.y }) <= 8) {
        arriveTs = pt.t;
      } else {
        break;
      }
    }
    hoverDwells.push(arriveTs === null ? 0 : Math.max(0, click.tDown - arriveTs));

    // Curvature & approach deceleration (trim trailing static hover points within 2px)
    const moving: PointerMoveSample[] = [];
    for (let i = 0; i < segment.length; i++) {
      const pt = segment[i]!;
      if (i > 0 && dist(segment[i - 1]!, pt) < 0.5) continue;
      moving.push(pt);
    }
    if (moving.length >= 4) {
      const a = moving[0]!;
      const b = moving[moving.length - 1]!;
      const chord = dist(a, b);
      if (chord >= 40) {
        let maxPerp = 0;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        for (let i = 1; i < moving.length - 1; i++) {
          const p = moving[i]!;
          const perp = Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / chord;
          if (perp > maxPerp) maxPerp = perp;
        }
        curvatures.push(maxPerp / chord);
      }
    }

    if (moving.length >= 6) {
      const startT = moving[0]!.t;
      const endT = moving[moving.length - 1]!.t;
      const totalDur = endT - startT;
      if (totalDur >= 30 && dist(moving[0]!, moving[moving.length - 1]!) >= 40) {
        const t25 = startT + totalDur * 0.25;
        const t75 = startT + totalDur * 0.75;
        let midDist = 0;
        let midTime = 0;
        let endDist = 0;
        let endTime = 0;
        for (let i = 1; i < moving.length; i++) {
          const prev = moving[i - 1]!;
          const cur = moving[i]!;
          const dt = cur.t - prev.t;
          if (dt <= 0) continue;
          const d = dist(prev, cur);
          const midPtT = (prev.t + cur.t) / 2;
          if (midPtT >= t25 && midPtT < t75) {
            midDist += d;
            midTime += dt;
          } else if (midPtT >= t75) {
            endDist += d;
            endTime += dt;
          }
        }
        if (midTime > 0 && endTime > 0 && midDist > 0) {
          const vMid = midDist / midTime;
          const vEnd = endDist / endTime;
          decelRatios.push(vEnd / vMid);
        }
      }
    }
  }

  // Click hold duration
  const clickHolds: number[] = [];
  for (const click of behavioral.pointerClicks) {
    if (click.tUp !== null) {
      clickHolds.push(Math.max(0, click.tUp - click.tDown));
    }
  }

  // Keyboard flight intervals (computed per field burst so constant per-field delay is caught!)
  const keydowns = behavioral.keyEvents.filter((k) => k.type === "keydown");
  const allFlights: number[] = [];
  const fieldFlightCvs: number[] = [];
  const flightsByField = new Map<string, number[]>();

  for (let i = 1; i < keydowns.length; i++) {
    const prev = keydowns[i - 1]!;
    const cur = keydowns[i]!;
    if (cur.targetId !== prev.targetId) continue;
    const dt = cur.t - prev.t;
    if (dt >= 0 && dt <= 1500) {
      allFlights.push(dt);
      const list = flightsByField.get(cur.targetId) ?? [];
      list.push(dt);
      flightsByField.set(cur.targetId, list);
    }
  }
  for (const list of flightsByField.values()) {
    if (list.length >= 4) {
      const m = mean(list);
      const sd = stddev(list);
      if (m !== null && sd !== null && m > 0) {
        fieldFlightCvs.push(sd / m);
      }
    }
  }
  const keyFlightMeanMs = mean(allFlights);
  const pooledFlightSd = stddev(allFlights);
  const pooledFlightCv =
    keyFlightMeanMs !== null && pooledFlightSd !== null && keyFlightMeanMs > 0
      ? pooledFlightSd / keyFlightMeanMs
      : null;
  const keyFlightCv =
    fieldFlightCvs.length > 0 ? median(fieldFlightCvs) : pooledFlightCv;

  // Keyboard hold durations (keyup - keydown paired by slot)
  const pendingDown = new Map<string, number>();
  const keyHolds: number[] = [];
  for (const ev of behavioral.keyEvents) {
    if (ev.type === "keydown") {
      pendingDown.set(ev.slot, ev.t);
    } else if (ev.type === "keyup") {
      const downT = pendingDown.get(ev.slot);
      if (downT !== undefined) {
        const hold = ev.t - downT;
        if (hold >= 0 && hold <= 1000) keyHolds.push(hold);
        pendingDown.delete(ev.slot);
      }
    }
  }
  const keyHoldMedianMs = median(keyHolds);
  const keyHoldMean = mean(keyHolds);
  const keyHoldSd = stddev(keyHolds);
  const keyHoldCv =
    keyHoldMean !== null && keyHoldSd !== null && keyHoldMean > 0
      ? keyHoldSd / keyHoldMean
      : null;

  // Programmatic input & clears
  let programmaticInputCount = 0;
  let programmaticClearCount = 0;
  for (const inp of behavioral.inputEvents) {
    if (inp.valueLength > inp.prevValueLength && !inp.hadRecentKeydown) {
      programmaticInputCount += 1;
    }
    if (inp.clearedToEmpty && !inp.hadRecentEraseKey) {
      programmaticClearCount += 1;
    }
  }

  // Untrusted events on main-frame streams (iframe trust is scored once in iframe-interaction
  // so untrusted iframe events are never penalized twice).
  let untrustedEventCount = 0;
  for (const m of behavioral.pointerMoves) if (!m.isTrusted) untrustedEventCount += 1;
  for (const c of behavioral.pointerClicks) {
    if (c.inIframe) continue;
    if (!c.isTrustedDown) untrustedEventCount += 1;
    if (c.isTrustedUp === false) untrustedEventCount += 1;
  }
  for (const k of behavioral.keyEvents) {
    if (k.targetId === "iframe-code") continue;
    if (!k.isTrusted) untrustedEventCount += 1;
  }
  for (const inp of behavioral.inputEvents) {
    if (inp.targetId === "iframe-code") continue;
    if (!inp.isTrusted) untrustedEventCount += 1;
  }

  // Load-to-first-action latency
  const loadToFirstActionMs =
    behavioral.firstActionTs !== null
      ? Math.max(0, behavioral.firstActionTs - behavioral.pageLoadTs)
      : null;

  // Scroll authenticity
  const scrolls = behavioral.scrollEvents;
  let programmaticScrolls = 0;
  const scrollDwells: number[] = [];
  for (let i = 0; i < scrolls.length; i++) {
    const s = scrolls[i]!;
    const authentic =
      s.viaWheel ||
      s.viaScrollKey ||
      s.viaScrollbarDrag === true ||
      s.viaFocusScroll === true;
    if (!authentic) programmaticScrolls += 1;
    if (i > 0) {
      const dt = s.t - scrolls[i - 1]!.t;
      if (dt >= 0) scrollDwells.push(dt);
    }
  }
  const programmaticScrollRatio =
    scrolls.length > 0 ? programmaticScrolls / scrolls.length : null;
  const scrollDwellMedianMs = median(scrollDwells);

  return {
    pointerTeleportRatio:
      evaluatedApproaches > 0 ? round3(teleportCount / evaluatedApproaches) : null,
    pointerCurvatureMedian:
      curvatures.length > 0 ? round3(median(curvatures)!) : null,
    pointerApproachDecelRatio:
      decelRatios.length > 0 ? round3(median(decelRatios)!) : null,
    hoverToClickDwellMedianMs:
      hoverDwells.length > 0 ? round2(median(hoverDwells)!) : null,
    clickHoldMedianMs:
      clickHolds.length > 0 ? round2(median(clickHolds)!) : null,
    keyFlightMeanMs: keyFlightMeanMs !== null ? round2(keyFlightMeanMs) : null,
    keyFlightCv: keyFlightCv !== null ? round3(keyFlightCv) : null,
    keyHoldMedianMs: keyHoldMedianMs !== null ? round2(keyHoldMedianMs) : null,
    keyHoldCv: keyHoldCv !== null ? round3(keyHoldCv) : null,
    programmaticInputCount,
    programmaticClearCount,
    untrustedEventCount,
    loadToFirstActionMs:
      loadToFirstActionMs !== null ? round2(loadToFirstActionMs) : null,
    programmaticScrollRatio:
      programmaticScrollRatio !== null ? round3(programmaticScrollRatio) : null,
    scrollDwellMedianMs:
      scrollDwellMedianMs !== null ? round2(scrollDwellMedianMs) : null,
    pointerMoveCount: behavioral.pointerMoves.length,
    clickCount: behavioral.pointerClicks.length,
    keydownCount: keydowns.length,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function evaluateBehavioralMetrics(
  behavioral: BehavioralTelemetryPayload,
  baseline?: HumanBaseline,
): {
  summary: BehavioralSummaryMetrics;
  metrics: BehavioralMetricResult[];
  score: number;
} {
  const summary = extractBehavioralSummary(behavioral);
  const metrics: BehavioralMetricResult[] = [];
  const ref = DEFAULT_HUMAN_REFERENCE;

  // Calibrate thresholds symmetrically from a clean human baseline when supplied,
  // bounded within realistic human ranges so a baseline can tighten or relax checks.
  const bm = baseline?.metrics;
  const minCurvature =
    bm?.pointerCurvatureMedian !== null && bm?.pointerCurvatureMedian !== undefined
      ? round3(clamp(bm.pointerCurvatureMedian * 0.45, 0.008, 0.06))
      : ref.minPointerCurvature;
  const maxApproachDecel =
    bm?.pointerApproachDecelRatio !== null && bm?.pointerApproachDecelRatio !== undefined
      ? round3(clamp(bm.pointerApproachDecelRatio + 0.2, 0.65, 0.92))
      : ref.maxApproachDecelRatio;
  const minHover =
    bm?.hoverToClickDwellMedianMs !== null && bm?.hoverToClickDwellMedianMs !== undefined
      ? round2(clamp(bm.hoverToClickDwellMedianMs * 0.5, 25, 180))
      : ref.minHoverDwellMs;
  const minClickHold =
    bm?.clickHoldMedianMs !== null && bm?.clickHoldMedianMs !== undefined
      ? round2(clamp(bm.clickHoldMedianMs * 0.55, 25, 110))
      : ref.minClickHoldMs;
  const minFlightMean =
    bm?.keyFlightMeanMs !== null && bm?.keyFlightMeanMs !== undefined
      ? round2(clamp(bm.keyFlightMeanMs * 0.5, 40, 140))
      : ref.minKeyFlightMeanMs;
  const minFlightCv =
    bm?.keyFlightCv !== null && bm?.keyFlightCv !== undefined
      ? round3(clamp(bm.keyFlightCv * 0.65, 0.14, 0.35))
      : ref.minKeyFlightCv;
  const minKeyHold =
    bm?.keyHoldMedianMs !== null && bm?.keyHoldMedianMs !== undefined
      ? round2(clamp(bm.keyHoldMedianMs * 0.55, 25, 100))
      : ref.minKeyHoldMs;
  const minLoadLatency =
    bm?.loadToFirstActionMs !== null && bm?.loadToFirstActionMs !== undefined
      ? round2(clamp(bm.loadToFirstActionMs * 0.35, 200, 1200))
      : ref.minLoadToFirstActionMs;
  const maxProgScroll =
    bm?.programmaticScrollRatio !== null && bm?.programmaticScrollRatio !== undefined
      ? round3(clamp(bm.programmaticScrollRatio + 0.15, 0.15, 0.4))
      : ref.maxProgrammaticScrollRatio;

  // 1. Pointer teleport ratio (max penalty 18)
  {
    const v = summary.pointerTeleportRatio;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "Insufficient clicks to evaluate";
    if (v !== null) {
      if (v >= ref.maxPointerTeleportRatio) {
        severity = "fail";
        penalty = 18;
        evidence = `${Math.round(v * 100)}% of clicks teleported without trajectory (${summary.pointerMoveCount} moves across ${summary.clickCount} clicks)`;
      } else if (v > ref.warnPointerTeleportRatio) {
        severity = "warn";
        penalty = 8;
        evidence = `${Math.round(v * 100)}% of clicks lacked full approach trajectory`;
      } else {
        evidence = `${Math.round(v * 100)}% teleport clicks (${summary.pointerMoveCount} moves across ${summary.clickCount} clicks)`;
      }
    }
    metrics.push({
      id: "pointer-teleport-ratio",
      label: "Pointer teleport ratio",
      value: v,
      unit: "ratio",
      referenceRange: `<= ${ref.warnPointerTeleportRatio}`,
      severity,
      penalty,
      evidence,
    });
  }

  // 2. Pointer path curvature (max penalty 10)
  {
    const v = summary.pointerCurvatureMedian;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No multi-point approach segments (>=40px) recorded";
    if (v === null) {
      if (summary.clickCount >= 2) {
        severity = "fail";
        penalty = 10;
        evidence = "Zero multi-point cursor paths recorded across clicks (pure teleportation)";
      }
    } else if (v < 0.005) {
      severity = "fail";
      penalty = 10;
      evidence = `Dead-straight linear paths (median curvature=${v})`;
    } else if (v < minCurvature) {
      severity = "warn";
      penalty = 4;
      evidence = `Very low path curvature (median=${v})`;
    } else {
      evidence = `Natural curved approach paths (median curvature=${v})`;
    }
    metrics.push({
      id: "pointer-curvature",
      label: "Pointer path curvature",
      value: v,
      unit: "ratio",
      referenceRange: `>= ${minCurvature}`,
      severity,
      penalty,
      evidence,
    });
  }

  // 3. Pointer approach deceleration (Fitts's law, max penalty 10)
  {
    const v = summary.pointerApproachDecelRatio;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No multi-step approach velocity profile available";
    if (v === null) {
      if (summary.clickCount >= 2) {
        severity = "warn";
        penalty = 6;
        evidence = "No approach deceleration profile (no multi-step pointer trajectories)";
      }
    } else if (v > 0.95) {
      severity = "fail";
      penalty = 10;
      evidence = `No terminal deceleration before target (end/mid velocity=${v}; uniform stepping)`;
    } else if (v > maxApproachDecel) {
      severity = "warn";
      penalty = 5;
      evidence = `Weak terminal deceleration (end/mid velocity=${v})`;
    } else {
      evidence = `Decelerates approaching target (end/mid velocity=${v})`;
    }
    metrics.push({
      id: "pointer-approach-deceleration",
      label: "Approach deceleration (Fitts)",
      value: v,
      unit: "ratio",
      referenceRange: `<= ${maxApproachDecel}`,
      severity,
      penalty,
      evidence,
    });
  }

  // 4. Hover-to-click dwell (max penalty 10)
  {
    const v = summary.hoverToClickDwellMedianMs;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No click samples";
    if (v !== null) {
      if (v < ref.failHoverDwellMs) {
        severity = "fail";
        penalty = 10;
        evidence = `Instant click on arrival (median hover dwell=${v}ms)`;
      } else if (v < minHover) {
        severity = "warn";
        penalty = 5;
        evidence = `Short hover hesitation (median=${v}ms)`;
      } else {
        evidence = `Natural pre-click hover pause (median=${v}ms)`;
      }
    }
    metrics.push({
      id: "hover-to-click-dwell",
      label: "Hover-to-click dwell",
      value: v,
      unit: "ms",
      referenceRange: `>= ${round2(minHover)}ms`,
      severity,
      penalty,
      evidence,
    });
  }

  // 5. Click hold duration (max penalty 12)
  {
    const v = summary.clickHoldMedianMs;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No completed pointerdown→pointerup pairs";
    if (v !== null) {
      if (v < ref.failClickHoldMs) {
        severity = "fail";
        penalty = 12;
        evidence = `Synthetic zero-hold click (median pointerdown→pointerup=${v}ms)`;
      } else if (v < minClickHold) {
        severity = "warn";
        penalty = 6;
        evidence = `Unusually brief click hold (median=${v}ms)`;
      } else {
        evidence = `Physical click hold duration (median=${v}ms)`;
      }
    }
    metrics.push({
      id: "click-hold-duration",
      label: "Click hold duration",
      value: v,
      unit: "ms",
      referenceRange: `>= ${round2(minClickHold)}ms`,
      severity,
      penalty,
      evidence,
    });
  }

  // 6. Keystroke flight variance & speed (max penalty 15)
  {
    const cv = summary.keyFlightCv;
    const meanMs = summary.keyFlightMeanMs;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No keystroke flight intervals recorded";
    if (summary.keydownCount < 4) {
      if (behavioral.inputEvents.length > 0) {
        severity = "fail";
        penalty = 15;
        evidence = `Form populated with only ${summary.keydownCount} keydown events (programmatic fill)`;
      }
    } else if (cv !== null && meanMs !== null) {
      if (cv < ref.failKeyFlightCv || meanMs < 30) {
        severity = "fail";
        penalty = 15;
        evidence = `Metronomic/robotic typing rhythm (within-field CV=${cv}, mean=${meanMs}ms)`;
      } else if (cv < minFlightCv || meanMs < minFlightMean) {
        severity = "warn";
        penalty = 8;
        evidence = `Low typing cadence variance or fast speed (within-field CV=${cv}, mean=${meanMs}ms)`;
      } else {
        evidence = `Variable human-like typing cadence (within-field CV=${cv}, mean=${meanMs}ms)`;
      }
    }
    metrics.push({
      id: "key-flight-variance",
      label: "Keystroke flight variance (CV)",
      value: cv,
      unit: "cv",
      referenceRange: `>= ${round3(minFlightCv)} (mean >= ${minFlightMean}ms)`,
      severity,
      penalty,
      evidence,
    });
  }

  // 7. Keystroke hold duration (max penalty 10)
  {
    const v = summary.keyHoldMedianMs;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No keydown→keyup hold pairs recorded";
    if (summary.keydownCount >= 4 && v !== null) {
      if (v < ref.failKeyHoldMs) {
        severity = "fail";
        penalty = 10;
        evidence = `Synthetic instant key release (median key hold=${v}ms, CV=${summary.keyHoldCv ?? "n/a"})`;
      } else if (v < minKeyHold) {
        severity = "warn";
        penalty = 5;
        evidence = `Short key hold duration (median=${v}ms, CV=${summary.keyHoldCv ?? "n/a"})`;
      } else {
        evidence = `Natural key hold duration (median=${v}ms, CV=${summary.keyHoldCv ?? "n/a"})`;
      }
    } else if (summary.keydownCount < 4 && behavioral.inputEvents.length > 0) {
      severity = "fail";
      penalty = 10;
      evidence = "No real key hold pairs recorded during form input";
    }
    metrics.push({
      id: "key-hold-duration",
      label: "Keystroke hold duration",
      value: v,
      unit: "ms",
      referenceRange: `>= ${minKeyHold}ms`,
      severity,
      penalty,
      evidence,
    });
  }

  // 8. Programmatic input / clears / untrusted events (max penalty 10)
  {
    const issues =
      summary.programmaticInputCount +
      summary.programmaticClearCount +
      summary.untrustedEventCount;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    const parts: string[] = [];
    if (summary.programmaticInputCount > 0) {
      parts.push(`${summary.programmaticInputCount} programmatic fill(s) without keydown`);
    }
    if (summary.programmaticClearCount > 0) {
      parts.push(`${summary.programmaticClearCount} programmatic clear(s) without Backspace/Delete`);
    }
    if (summary.untrustedEventCount > 0) {
      parts.push(`${summary.untrustedEventCount} untrusted DOM event(s)`);
    }
    if (summary.programmaticInputCount > 0 || summary.untrustedEventCount > 0) {
      severity = "fail";
      penalty = 10;
    } else if (summary.programmaticClearCount > 0) {
      severity = "warn";
      penalty = 5;
    }
    metrics.push({
      id: "programmatic-input",
      label: "Input authenticity & trusted events",
      value: issues,
      unit: "count",
      referenceRange: "0",
      severity,
      penalty,
      evidence: parts.length > 0 ? parts.join("; ") : "All inputs backed by trusted keystrokes",
    });
  }

  // 9. Load-to-first-action latency (max penalty 5)
  {
    const v = summary.loadToFirstActionMs;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No interaction recorded";
    if (v !== null) {
      if (v < ref.failLoadToFirstActionMs) {
        severity = "fail";
        penalty = 5;
        evidence = `Inhumanly fast reaction after load (${v}ms)`;
      } else if (v < minLoadLatency) {
        severity = "warn";
        penalty = 2;
        evidence = `Fast reaction after load (${v}ms)`;
      } else {
        evidence = `Natural initial reaction latency (${v}ms)`;
      }
    }
    metrics.push({
      id: "load-to-first-action",
      label: "Load-to-first-action latency",
      value: v,
      unit: "ms",
      referenceRange: `>= ${minLoadLatency}ms`,
      severity,
      penalty,
      evidence,
    });
  }

  // 10. Scroll authenticity (max penalty 8 — total possible penalties capped at 100)
  {
    const v = summary.programmaticScrollRatio;
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence = "No scroll events recorded";
    if (v !== null) {
      if (v > 0.75) {
        severity = "fail";
        penalty = 8;
        const dwellLabel =
          summary.scrollDwellMedianMs !== null ? `${summary.scrollDwellMedianMs}ms` : "n/a";
        evidence = `${Math.round(v * 100)}% programmatic scrolls without wheel/key input (dwell=${dwellLabel})`;
      } else if (v > maxProgScroll) {
        severity = "warn";
        penalty = 4;
        evidence = `${Math.round(v * 100)}% programmatic scroll events`;
      } else {
        evidence = `Authentic human scrolling (${Math.round(v * 100)}% programmatic)`;
      }
    }
    metrics.push({
      id: "scroll-authenticity",
      label: "Scroll authenticity (wheel vs JS)",
      value: v,
      unit: "ratio",
      referenceRange: `<= ${maxProgScroll}`,
      severity,
      penalty,
      evidence,
    });
  }

  // 11. Same-origin iframe verification coverage & authenticity
  {
    const iframe = behavioral.iframeInteraction;
    const iframeClicks = behavioral.pointerClicks.filter((c) => c.inIframe);
    let severity: CheckSeverity = "pass";
    let penalty = 0;
    let evidence: string;
    if (!iframe.attempted) {
      severity = "warn";
      penalty = 0;
      evidence = "Same-origin iframe verification step was skipped (not attempted)";
    } else if (iframe.pointerTrusted === false || iframe.keyTrusted === false) {
      severity = "fail";
      penalty = 6;
      evidence = `Untrusted iframe event(s): pointerTrusted=${String(iframe.pointerTrusted)}, keyTrusted=${String(iframe.keyTrusted)}`;
    } else {
      evidence = `Completed (${iframe.typedLength} chars, clicked=${iframe.clicked}, capturedClicks=${iframeClicks.length})`;
    }
    metrics.push({
      id: "iframe-interaction",
      label: "Same-origin iframe interaction",
      value: iframe.attempted ? 1 : 0,
      unit: "flag",
      referenceRange: "attempted",
      severity,
      penalty,
      evidence,
    });
  }

  let totalPenalty = 0;
  for (const m of metrics) totalPenalty += m.penalty;
  const score = Math.max(0, Math.min(100, Math.round(100 - totalPenalty)));

  return { summary, metrics, score };
}

export function evaluateObservationFootprint(
  observation: ObservationFootprintPayload,
): CheckFinding[] {
  const findings: CheckFinding[] = [];

  findings.push({
    id: "programmatic-scroll-before-pointer",
    label: "Programmatic scroll jumps before pointer arrival",
    severity:
      observation.scrollBeforePointerCount > 0
        ? "fail"
        : observation.programmaticScrollJumps > 0
          ? "warn"
          : "pass",
    evidence:
      observation.scrollBeforePointerCount > 0
        ? `${observation.scrollBeforePointerCount} programmatic scroll jump(s) within 250ms before pointer click (${observation.programmaticScrollJumps} total jumps)`
        : observation.programmaticScrollJumps > 0
          ? `${observation.programmaticScrollJumps} programmatic scroll jump(s) without wheel/key events`
          : "No unexpected programmatic scroll jumps",
  });

  findings.push({
    id: "focus-blur-churn",
    label: "Window/visibility focus-blur churn",
    severity: observation.focusBlurChurnCount >= 6 ? "warn" : "pass",
    evidence: `${observation.focusBlurChurnCount} window focus/blur/visibility transitions recorded`,
  });

  const unexpectedAttrs = observation.unexpectedDataAttributes.filter(
    (a) => a !== "data-shield-complete",
  );
  findings.push({
    id: "dom-observation-artifacts",
    label: "DOM attribute injection during observation",
    severity: unexpectedAttrs.length > 0 ? "fail" : "pass",
    evidence:
      unexpectedAttrs.length > 0
        ? `Unexpected mutated attributes: ${unexpectedAttrs.join(", ")} (${observation.domAttributeMutations} total mutations)`
        : `No unexpected data/aria attribute injections (${observation.domAttributeMutations} attribute mutations)`,
  });

  return findings;
}

export function scoreSubmission(
  submission: ProbeSubmission,
  options: {
    hostContext: HostContext;
    baseline?: HumanBaseline | undefined;
  },
): ScorecardResult {
  const hardTells = evaluateHardTells(
    submission.protocol,
    submission.environment.browserSurface.userAgent,
  );
  const environmentFlags = evaluateEnvironmentFlags(
    submission.environment,
    options.hostContext,
  );
  // Promote HeadlessChrome UA to hard tell visibility as well by counting hard tells accurately
  const headlessUaFlag = environmentFlags.find((f) => f.id === "headless-user-agent");
  const allHardTells =
    headlessUaFlag !== undefined
      ? [
          ...hardTells,
          {
            ...headlessUaFlag,
            id: "headless-user-agent-tell",
          },
        ]
      : hardTells;

  const hardTellsFailed = allHardTells.filter((h) => h.severity === "fail").length;
  const envWithoutDup = environmentFlags.filter((f) => f.id !== "headless-user-agent");
  const environmentFailures = envWithoutDup.filter((f) => f.severity === "fail").length;
  const environmentWarnings = envWithoutDup.filter((f) => f.severity === "warn").length;

  const observationFlags = evaluateObservationFootprint(submission.observation);
  const observationFailures = observationFlags.filter((f) => f.severity === "fail").length;

  const behavioralEval = evaluateBehavioralMetrics(
    submission.behavioral,
    options.baseline,
  );

  let verdict: OverallVerdict = "clean";
  if (hardTellsFailed > 0) {
    verdict = "detected-hard";
  } else if (behavioralEval.score < 60) {
    verdict = "detected-behavioral";
  } else if (
    behavioralEval.score < 80 ||
    environmentFailures > 0 ||
    observationFailures > 0
  ) {
    verdict = "suspicious";
  }

  return {
    sessionId: submission.sessionId,
    runnerName: options.hostContext.runnerName,
    verdict,
    hardTells: allHardTells,
    hardTellsFailed,
    environmentFlags: envWithoutDup,
    environmentWarnings,
    environmentFailures,
    observationFlags,
    observationFailures,
    behavioralScore: behavioralEval.score,
    behavioralMetrics: behavioralEval.metrics,
    behavioralSummary: behavioralEval.summary,
    baselineSource: options.baseline !== undefined ? "human-baseline" : "built-in-reference",
    hostContext: options.hostContext,
  };
}

/**
 * Extract strictly anonymous statistical metrics for human baseline storage.
 * No PII, form text, emails, names, or raw key codes are ever retained.
 */
export function extractHumanBaseline(
  submission: ProbeSubmission,
  hostContext: HostContext,
): HumanBaseline {
  const hardTells = evaluateHardTells(
    submission.protocol,
    submission.environment.browserSurface.userAgent,
  );
  const hardTellsPassed =
    hardTells.every((h) => h.severity !== "fail") &&
    !submission.environment.browserSurface.headlessUa;
  const summary = extractBehavioralSummary(submission.behavioral);

  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    hostSummary: {
      platform: hostContext.platform,
      arch: hostContext.arch,
      hasDisplay: hostContext.hasDisplay,
    },
    hardTellsPassed,
    metrics: {
      pointerTeleportRatio: summary.pointerTeleportRatio,
      pointerCurvatureMedian: summary.pointerCurvatureMedian,
      pointerApproachDecelRatio: summary.pointerApproachDecelRatio,
      hoverToClickDwellMedianMs: summary.hoverToClickDwellMedianMs,
      clickHoldMedianMs: summary.clickHoldMedianMs,
      keyFlightMeanMs: summary.keyFlightMeanMs,
      keyFlightCv: summary.keyFlightCv,
      keyHoldMedianMs: summary.keyHoldMedianMs,
      keyHoldCv: summary.keyHoldCv,
      loadToFirstActionMs: summary.loadToFirstActionMs,
      programmaticScrollRatio: summary.programmaticScrollRatio,
      scrollDwellMedianMs: summary.scrollDwellMedianMs,
    },
  };
}

export async function saveHumanBaseline(
  filePath: string,
  baseline: HumanBaseline,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
}

export async function loadHumanBaseline(
  filePath: string,
  options: { allowTainted?: boolean } = {},
): Promise<HumanBaseline> {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<HumanBaseline>;
  if (parsed.version !== 1 || typeof parsed.metrics !== "object" || parsed.metrics === null) {
    throw new Error(`Invalid human baseline JSON at ${filePath}`);
  }
  if (parsed.hardTellsPassed !== true && options.allowTainted !== true) {
    throw new Error(
      `Refusing to load tainted baseline at ${filePath}: hardTellsPassed=${String(parsed.hardTellsPassed)} (recorded with automation or DevTools tells active). Re-capture in stock Chrome without DevTools open.`,
    );
  }
  return parsed as HumanBaseline;
}
