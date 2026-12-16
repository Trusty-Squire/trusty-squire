// Opaque browser-driver barrel (Squirewright-only).

export * from "./types.js";
export {
  RawCdpClient,
  PipeCdpTransport,
  WebSocketCdpTransport,
  connectWebSocketTransport,
  FORBIDDEN_CDP_METHODS,
  CdpForbiddenMethodError,
  CdpProtocolError,
  CdpTimeoutError,
  CdpAbortedError,
  type CdpTransport,
  type CdpSendOptions,
  type CdpEventHandler,
  type IsolatedWorldEvalOptions,
  type RawCdpClientOptions,
} from "./squirewright/cdp-client.js";
export {
  launchSquirewrightChrome,
  connectSquirewrightRemote,
  buildSquirewrightLaunchArgs,
  resolveSquirewrightDisplayLaunch,
  probeSquirewrightEgressGeo,
  resolveSquirewrightChromeBinary,
  resolveStickyProxyForProfile,
  resolveLaunchProxy,
  formatChromeProxyServerArg,
  peekStickyProxyForProfile,
  canonicalProxyKey,
  writeProfilePreferredLanguages,
  type SquirewrightLaunchOptions,
  type SquirewrightLaunchArgOptions,
  type SquirewrightDisplayLaunchDeps,
  type ResolvedSquirewrightDisplayLaunch,
  type SquirewrightRemoteConnectOptions,
  type LaunchedSquirewrightChrome,
  type StickyProfileProxyRecord,
} from "./squirewright/launcher.js";
export {
  createSeededRng,
  generateHumanMousePath,
  generateKeystrokeDelays,
  generateWheelTicks,
  sampleClickDwellMs,
  sampleHoverSettleMs,
  sampleKeyHoldMs,
  resolvePrintableAsciiKey,
  dispatchHumanClick,
  dispatchHumanType,
  dispatchHumanWheel,
  dispatchKeyPress,
  type PointerPoint,
  type MouseMotionStep,
  type WheelTickStep,
  type HumanInputOptions,
  type RandomSource,
} from "./squirewright/human-input.js";
export {
  SquirewrightDriver,
  type SquirewrightDriverOptions,
  type SquirewrightDialogRecord,
  type SquirewrightFileChooserRecord,
  type SquirewrightFileChooserEvent,
  type SquirewrightAuthChallengeEvent,
  type SquirewrightSelectOptionInfo,
  type SquirewrightSelectMenuInfo,
  type SquirewrightDownloadRecord,
  type SquirewrightPageLifecycleEvent,
  type CdpCookie,
} from "./squirewright/driver.js";
export { SquirewrightSessionView } from "./squirewright/session-view.js";
export {
  createSquirewrightLiveShareProvider,
  isUniformBlankJpegBase64,
  type SquirewrightLiveShareOptions,
  type ExtendedReplLiveShareProvider,
  type SquirewrightShareTunnel,
  type SquirewrightShareTunnelFactory,
} from "./squirewright/live-share.js";
export {
  ShareGateway,
  SHARE_SESSION_COOKIE_NAME,
  resolveShareRelayUrl,
  type ShareGatewayOptions,
  type ShareGatewayRoute,
  type RegisteredShareHandle,
  type RelayClientTuningOptions,
  type ShareRelayAuth,
} from "./squirewright/share-gateway.js";
export {
  openRelayShareSession,
  toRelayWebSocketUrl,
  DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN,
  type RelayShareRegistrationOptions,
  type RelayRegisteredShareHandle,
} from "./squirewright/relay-share-client.js";
export {
  detectTier1CaptchaWidgets,
  attemptTier1LocalCaptcha,
  captchaWidgetKindForFrameUrl,
  isCaptchaFrameUrl,
  isRecaptchaCheckboxFrameUrl,
  captchaVisionProviderForFrameUrl,
  CAPTCHA_VISION_MAX_WAVES,
  type CaptchaKind,
  type CaptchaVisionAction,
  type CaptchaVisionChallenge,
  type CaptchaVisionSolver,
  type CaptchaVisionTile,
  type DetectedCaptchaWidget,
  type DetectedCaptchaState,
  type Tier1CaptchaKind,
  type Tier1CaptchaResult,
  type Tier1CaptchaOptions,
} from "./squirewright/captcha-tier1.js";
export {
  decodePng,
  estimateJigsawGap,
  type DecodedImage,
  type JigsawGapEstimate,
} from "./squirewright/captcha-slider.js";

/** Browser driver backend identifier (Squirewright-only in v2.0). */
export type DriverBackendKind = "squirewright";

/** Resolve the configured driver backend (always `"squirewright"`). */
export function resolveDriverBackendKind(
  explicit?: DriverBackendKind,
  env: NodeJS.ProcessEnv = process.env,
): DriverBackendKind {
  if (explicit === "squirewright") return "squirewright";
  const raw = (env.TRUSTY_SQUIRE_DRIVER ?? env.SQUIRE_DRIVER_BACKEND)?.trim().toLowerCase();
  if (raw === "patchright" || raw === "playwright") {
    throw new Error(
      `unsupported_driver_backend: "${raw}" was removed in v2.0; Squirewright is the only browser driver`,
    );
  }
  return "squirewright";
}
