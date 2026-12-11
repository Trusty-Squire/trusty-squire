// Opaque browser-driver barrel & backend selector (Milestone 3 / vNext).

export * from "./types.js";
export { OpaqueBrowserDriverAdapter, createOpaqueBrowserDriver } from "./adapter.js";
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
  probeSquirewrightEgressGeo,
  resolveSquirewrightChromeBinary,
  resolveStickyProxyForProfile,
  peekStickyProxyForProfile,
  canonicalProxyKey,
  writeProfilePreferredLanguages,
  type SquirewrightLaunchOptions,
  type SquirewrightLaunchArgOptions,
  type SquirewrightRemoteConnectOptions,
  type LaunchedSquirewrightChrome,
  type StickyProfileProxyRecord,
} from "./squirewright/launcher.js";
export {
  createSeededRng,
  generateHumanMousePath,
  generateKeystrokeDelays,
  sampleClickDwellMs,
  dispatchHumanClick,
  dispatchHumanType,
  dispatchKeyPress,
  type PointerPoint,
  type MouseMotionStep,
  type HumanInputOptions,
  type RandomSource,
} from "./squirewright/human-input.js";
export {
  SquirewrightDriver,
  type SquirewrightDriverOptions,
  type SquirewrightDialogRecord,
  type SquirewrightFileChooserRecord,
  type SquirewrightDownloadRecord,
} from "./squirewright/driver.js";
export { SquirewrightSessionView } from "./squirewright/session-view.js";
export {
  createSquirewrightLiveShareProvider,
  type SquirewrightShareTunnel,
  type SquirewrightShareTunnelFactory,
} from "./squirewright/live-share.js";
export {
  detectTier1CaptchaWidgets,
  attemptTier1LocalCaptcha,
  type DetectedCaptchaWidget,
  type DetectedCaptchaState,
  type Tier1CaptchaResult,
  type Tier1CaptchaOptions,
} from "./squirewright/captcha-tier1.js";

/** Selectable REPL driver backend implementations. */
export type DriverBackendKind = "patchright" | "squirewright";

/** Resolve the configured REPL driver backend (`"squirewright"` default, or `"patchright"` override). */
export function resolveDriverBackendKind(
  explicit?: DriverBackendKind,
  env: NodeJS.ProcessEnv = process.env,
): DriverBackendKind {
  if (explicit === "squirewright" || explicit === "patchright") {
    return explicit;
  }
  const raw = (env.TRUSTY_SQUIRE_DRIVER ?? env.SQUIRE_DRIVER_BACKEND)?.trim().toLowerCase();
  if (raw === "patchright") return "patchright";
  if (raw === "squirewright") return "squirewright";
  return "squirewright";
}
