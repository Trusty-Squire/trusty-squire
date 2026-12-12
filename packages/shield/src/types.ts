export type ShieldMode = "run" | "human" | "serve";

export type ShieldRunnerId =
  | "vanilla-playwright"
  | "squirewright-ax"
  | "squirewright-full"
  | "squirewright-fast";

export type CheckSeverity = "pass" | "warn" | "fail";

export type OverallVerdict =
  | "detected-hard"
  | "detected-behavioral"
  | "suspicious"
  | "clean";

export interface HostContext {
  platform: string;
  arch: string;
  nodeVersion: string;
  display: string | null;
  hasDisplay: boolean;
  runnerName: string;
  channel?: string | null | undefined;
  launchMode?: string | null | undefined;
  stealthProfile?: string | null | undefined;
}

export interface RuntimeTrapSnapshot {
  consoleDebugGetter: boolean;
  errorStackGetter: boolean;
  prepareStackTrace: boolean;
  triggered: boolean;
}

export interface WorkerNavSnapshot {
  userAgent: string;
  platform: string;
  languages: string[];
  hardwareConcurrency: number | null;
  deviceMemory: number | null;
  webdriver: boolean | null;
}

export interface NativeFunctionCheck {
  name: string;
  native: boolean;
  snippet: string;
}

export interface ProtocolProbePayload {
  runtimeEnableTrap: {
    initial: RuntimeTrapSnapshot;
    duringSession: RuntimeTrapSnapshot;
    postInteraction: RuntimeTrapSnapshot;
    triggered: boolean;
  };
  webdriver: {
    value: unknown;
    ownPropertyOnNavigator: boolean;
    prototypeDescriptorExists: boolean;
    prototypeGetterNative: boolean;
    prototypeGetterSnippet: string | null;
  };
  automationGlobals: {
    matchedWindowKeys: string[];
    matchedDocumentKeys: string[];
    chromePresent: boolean;
    chromeRuntimePresent: boolean;
    chromeRuntimeIdPresent: boolean;
    chromeCsiPresent: boolean;
    chromeLoadTimesPresent: boolean;
    chromeRuntimeAnomaly: boolean;
  };
  nativeFunctionIntegrity: {
    checks: NativeFunctionCheck[];
    allNative: boolean;
  };
  workerConsistency: {
    available: boolean;
    error: string | null;
    main: WorkerNavSnapshot;
    worker: WorkerNavSnapshot | null;
    mismatches: string[];
  };
}

export interface EnvironmentProbePayload {
  webgl: {
    available: boolean;
    vendor: string | null;
    renderer: string | null;
    unmaskedVendor: string | null;
    unmaskedRenderer: string | null;
    softwareRenderer: boolean;
    canvasReadable: boolean;
    canvasHash: string | null;
    webglPixelHash: string | null;
  };
  windowGeometry: {
    outerWidth: number;
    outerHeight: number;
    innerWidth: number;
    innerHeight: number;
    screenWidth: number;
    screenHeight: number;
    availWidth: number;
    availHeight: number;
    screenX: number;
    screenY: number;
    devicePixelRatio: number;
    chromeWidthDelta: number;
    chromeHeightDelta: number;
    zeroChrome: boolean;
    originZeroZero: boolean;
  };
  permissions: {
    clipboardRead: string | null;
    clipboardWrite: string | null;
    notifications: string | null;
    geolocation: string | null;
    preGrantedWithoutGesture: string[];
  };
  browserSurface: {
    userAgent: string;
    headlessUa: boolean;
    pluginsLength: number;
    mimeTypesLength: number;
    pdfViewerEnabled: boolean | null;
    h264Support: string;
    aacSupport: string;
    intlTimeZone: string | null;
    timezoneOffsetMinutes: number;
    timezoneConsistent: boolean;
    languages: string[];
  };
}

export interface PointerMoveSample {
  t: number;
  x: number;
  y: number;
  isTrusted: boolean;
  coalescedCount: number;
  buttons: number;
}

export interface PointerClickSample {
  tDown: number;
  tUp: number | null;
  x: number;
  y: number;
  targetTag: string;
  targetId: string;
  isTrustedDown: boolean;
  isTrustedUp: boolean | null;
  inIframe: boolean;
}

export interface KeyEventSample {
  type: "keydown" | "keyup";
  slot: string;
  t: number;
  isTrusted: boolean;
  targetId: string;
  isEraseKey: boolean;
  isSelectAll: boolean;
}

export interface InputEventSample {
  t: number;
  targetId: string;
  inputType: string | null;
  isTrusted: boolean;
  valueLength: number;
  prevValueLength: number;
  clearedToEmpty: boolean;
  hadRecentEraseKey: boolean;
  hadRecentKeydown: boolean;
}

export interface ScrollEventSample {
  t: number;
  scrollY: number;
  deltaY: number;
  viaWheel: boolean;
  viaScrollKey: boolean;
  viaScrollbarDrag?: boolean | undefined;
  viaFocusScroll?: boolean | undefined;
  wheelTrusted: boolean | null;
}

export interface IframeTelemetrySample {
  attempted: boolean;
  focused: boolean;
  typedLength: number;
  clicked: boolean;
  pointerTrusted: boolean | null;
  keyTrusted: boolean | null;
}

export interface BehavioralTelemetryPayload {
  pageLoadTs: number;
  firstActionTs: number | null;
  submitTs: number | null;
  pointerMoves: PointerMoveSample[];
  pointerClicks: PointerClickSample[];
  keyEvents: KeyEventSample[];
  inputEvents: InputEventSample[];
  scrollEvents: ScrollEventSample[];
  iframeInteraction: IframeTelemetrySample;
}

export interface FocusBlurSample {
  t: number;
  type: "window-focus" | "window-blur" | "visibility-change" | "field-focus" | "field-blur";
  targetId: string;
  visibilityState: string;
}

export interface ObservationFootprintPayload {
  focusBlurEvents: FocusBlurSample[];
  programmaticScrollJumps: number;
  scrollBeforePointerCount: number;
  domAttributeMutations: number;
  unexpectedDataAttributes: string[];
  focusBlurChurnCount: number;
}

export interface ProbeSubmission {
  sessionId: string;
  runner?: string | undefined;
  submittedAt: string;
  protocol: ProtocolProbePayload;
  environment: EnvironmentProbePayload;
  behavioral: BehavioralTelemetryPayload;
  observation: ObservationFootprintPayload;
}

export interface CheckFinding {
  id: string;
  label: string;
  severity: CheckSeverity;
  evidence: string;
  hostContextSensitive?: boolean | undefined;
}

export interface BehavioralMetricResult {
  id: string;
  label: string;
  value: number | null;
  unit: string;
  referenceRange: string;
  severity: CheckSeverity;
  penalty: number;
  evidence: string;
}

export interface BehavioralSummaryMetrics {
  pointerTeleportRatio: number | null;
  pointerCurvatureMedian: number | null;
  pointerApproachDecelRatio: number | null;
  hoverToClickDwellMedianMs: number | null;
  clickHoldMedianMs: number | null;
  keyFlightMeanMs: number | null;
  keyFlightCv: number | null;
  keyHoldMedianMs: number | null;
  keyHoldCv: number | null;
  programmaticInputCount: number;
  programmaticClearCount: number;
  untrustedEventCount: number;
  loadToFirstActionMs: number | null;
  programmaticScrollRatio: number | null;
  scrollDwellMedianMs: number | null;
  pointerMoveCount: number;
  clickCount: number;
  keydownCount: number;
}

export interface ScorecardResult {
  sessionId: string;
  runnerName: string;
  verdict: OverallVerdict;
  hardTells: CheckFinding[];
  hardTellsFailed: number;
  environmentFlags: CheckFinding[];
  environmentWarnings: number;
  environmentFailures: number;
  observationFlags: CheckFinding[];
  observationFailures: number;
  behavioralScore: number;
  behavioralMetrics: BehavioralMetricResult[];
  behavioralSummary: BehavioralSummaryMetrics;
  baselineSource: "built-in-reference" | "human-baseline";
  hostContext: HostContext;
}

export interface HumanBaseline {
  version: 1;
  capturedAt: string;
  hostSummary: {
    platform: string;
    arch: string;
    hasDisplay: boolean;
  };
  hardTellsPassed: boolean;
  metrics: {
    pointerTeleportRatio: number | null;
    pointerCurvatureMedian: number | null;
    pointerApproachDecelRatio: number | null;
    hoverToClickDwellMedianMs: number | null;
    clickHoldMedianMs: number | null;
    keyFlightMeanMs: number | null;
    keyFlightCv: number | null;
    keyHoldMedianMs: number | null;
    keyHoldCv: number | null;
    loadToFirstActionMs: number | null;
    programmaticScrollRatio: number | null;
    scrollDwellMedianMs: number | null;
  };
}

export interface RunnerExecutionReport {
  runnerName: string;
  durationMs: number;
  error?: string | undefined;
  scorecard?: ScorecardResult | undefined;
}

export interface ComparativeReport {
  generatedAt: string;
  host: {
    platform: string;
    arch: string;
    nodeVersion: string;
    display: string | null;
    hasDisplay: boolean;
  };
  baselineSource: "built-in-reference" | "human-baseline";
  baselinePath: string | null;
  runs: RunnerExecutionReport[];
  humanBaseline?: HumanBaseline | undefined;
}
