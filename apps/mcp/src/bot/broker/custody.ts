import type { ProfileProcessIdentity } from "../profile.js";

export type SessionReapPinKind = "ceremony" | "share";

export interface ExternalBrowserProcessHandle {
  /** True only once the spawned OS browser process has confirmed exit. */
  readonly isProcessExited: () => boolean;
  /** Attempt to terminate the spawned OS browser process; rejects if exit is unproven. */
  readonly closeProcess: () => Promise<void>;
}

export interface ExternalBrowserCellLiveHandle<TDriver = unknown> {
  readonly driver: TDriver;
  readonly proxyKey: string | null;
  /** True when the driver's transport is disconnected/unusable and must never be reused. */
  readonly isClosed: () => boolean;
  /**
   * True only once the owned OS browser process has confirmed exit.
   * Defaults to `isClosed()` for drivers without a separate local child process.
   */
  readonly isProcessExited?: () => boolean;
  readonly chromeIdentity?: () => ProfileProcessIdentity | null;
  readonly close: () => Promise<void>;
}

export interface ExternalBrowserCellLaunchContext {
  readonly profileDir: string;
  readonly background: boolean;
  readonly launchMarker: string;
  readonly signal: AbortSignal;
  readonly withProfileLease: <T>(dir: string, fn: () => T) => T;
  /** Registered synchronously right after spawn before handshake or identity lookup. */
  readonly onProcessSpawned: (handle: ExternalBrowserProcessHandle) => void;
  readonly onSpawned: (chrome: ProfileProcessIdentity) => Promise<void>;
}

export interface ExternalBrowserCellAcquireOptions<TDriver> {
  profileDir?: string;
  profile?: string;
  background?: boolean;
  /** Explicit proxy requested by this open (null/undefined adopts active cell proxy). */
  proxyKey?: string | null;
  /** When true, require direct (unproxied) egress and refuse reusing a proxied cell. */
  requireDirectProxy?: boolean;
  /** Effective proxy key when creating a new cell (e.g. sticky proxy from disk). */
  initialProxyKey?: string | null;
  /** Optional hook returning remaining cookie-flush hold ms to defer idle teardown after the last session releases. */
  deferIdleTeardownMs?: (profileDir: string) => number;
  signal?: AbortSignal;
  launch: (
    ctx: ExternalBrowserCellLaunchContext,
  ) => Promise<ExternalBrowserCellLiveHandle<TDriver>>;
}

export interface ExternalBrowserCellHandle<TDriver = unknown> {
  readonly driver: TDriver;
  readonly profileDir: string;
  readonly profile?: string;
  /** True for the first session claiming the browser's initial blank/landing page. */
  readonly claimedInitialPage: boolean;
  /**
   * Release this session's claim on the shared external cell. When sibling
   * sessions remain active, invokes `beforeSharedRelease` (e.g. to close only
   * this session's tabs) and keeps Chrome + the SQLite profile lease alive.
   * When the last session releases, closes Chrome and releases the SQLite lease.
   */
  release(beforeSharedRelease?: () => Promise<void>): Promise<void>;
}

/** Installed only by the browser-owning broker entrypoint, never by MCP
 * clients. Manages per-profile Squirewright browser cells under kernel-released
 * SQLite profile locks. */
export interface BrokerBrowserCustody {
  /** Acquire or reuse a Squirewright durable browser cell under this custody
   * pool's exclusive SQLite lease, stale-owner fence, owner metadata, and
   * `profileDeviceIdentity` keying. */
  acquireExternalCell<TDriver>(
    options: ExternalBrowserCellAcquireOptions<TDriver>,
  ): Promise<ExternalBrowserCellHandle<TDriver>>;
  /** The proxy the shared browser is currently live (or launching) under,
   * or undefined when none is live or the browser runs bare. */
  liveProxyUrl?(profileDir?: string): string | undefined;
  /** True when this custody pool currently owns an active browser cell on `profileDir`. */
  hasActiveProfile?(profileDir: string): boolean;
  /** True when this custody pool currently owns an active Squirewright browser cell on `profileDir`. */
  hasActiveExternalProfile?(profileDir: string): boolean;
  /** Run `fn` under exclusive profile custody for `profileDir`. */
  withProfileOperationLease?<T>(profileDir: string, fn: () => T): T;
  /** Default idle TTL (ms) for ephemeral sessions when callers omit an override. */
  readonly defaultEphemeralIdleTtlMs?: number;
}

let custody: BrokerBrowserCustody | undefined;
export function installBrokerBrowserCustody(value: BrokerBrowserCustody): void {
  if (custody !== undefined) throw new Error("Broker browser custody is already installed");
  custody = value;
}
/** Test-only helper to replace or clear broker browser custody between test cases. */
export function resetBrokerBrowserCustodyForTest(value?: BrokerBrowserCustody): void {
  custody = value;
}
export function brokerBrowserCustody(): BrokerBrowserCustody | undefined {
  return custody;
}
