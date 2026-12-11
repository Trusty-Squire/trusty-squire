import type { BrowserController } from "../browser.js";
import type { ProfileProcessIdentity } from "../profile.js";

export interface BrokerAcquireOptions {
  profileDir?: string;
  /** Optional validated durable profile slug (`personal`, `work`, etc.) resolved under `~/.trusty-squire/profiles/<slug>`. */
  profile?: string;
  /** When true, acquire an isolated disposable `BrowserContext` instead of attaching to the persistent profile context. */
  ephemeral?: boolean;
  /** Optional idle TTL in milliseconds for disposable ephemeral sessions. */
  ephemeralIdleTtlMs?: number;
  /** Optional hook invoked when an idle ephemeral session is deterministically reaped. */
  onEphemeralReaped?: () => void | Promise<void>;
  /** Launch background Chrome with non-focus-stealing cross-platform flags. */
  background?: boolean;
  proxyUrl?: string;
}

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
  /** Effective proxy key when creating a new cell (e.g. sticky proxy from disk). */
  initialProxyKey?: string | null;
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
 * clients. Lifecycle keeps the existing drain/audit/cleanup transaction. */
export interface BrokerBrowserCustody {
  /** `accountId` is the account the acquiring call named, when it named one;
   * a ceremony open names none and touches no binding. */
  acquire(
    options: BrokerAcquireOptions,
    accountId?: string,
  ): Promise<{
    browser: BrowserController;
    profileDir: string;
    profile?: string;
    ephemeral?: boolean;
  }>;
  /** Acquire or reuse an external-driver (e.g. Squirewright) durable browser
   * cell under this custody pool's exclusive SQLite lease, stale-owner fence,
   * owner metadata, and `profileDeviceIdentity` keying. */
  acquireExternalCell?<TDriver>(
    options: ExternalBrowserCellAcquireOptions<TDriver>,
  ): Promise<ExternalBrowserCellHandle<TDriver>>;
  /** The proxy the shared browser is currently live (or launching) under,
   * or undefined when none is live or the browser runs bare. Optional: only
   * the real browser-owning broker provides it. */
  liveProxyUrl?(profileDir?: string): string | undefined;
  /** Atomic custody join for an external CDP driver (Squirewright) onto a
   * profile that already has a live legacy Chrome: validates account binding
   * and proxy compatibility BEFORE returning the CDP endpoint and pinning
   * the runtime against in-band identity recycle. Returns `null` when no
   * legacy browser is active on that profile. */
  joinProfileForExternalCdp?(
    options: { profileDir?: string; profile?: string; proxyUrl?: string },
    accountId?: string,
  ): Promise<{ cdpEndpoint: string; profileDir: string; release: () => void } | null>;
  /** True when this custody pool currently owns an active browser (Patchright
   * or external/Squirewright) or pending session on `profileDir`. */
  hasActiveProfile?(profileDir: string): boolean;
  /** True when this custody pool currently owns an active legacy Patchright
   * browser or pending legacy open on `profileDir`. */
  hasActiveLegacyProfile?(profileDir: string): boolean;
  /** True when this custody pool currently owns an active external
   * (Squirewright) browser cell on `profileDir`. */
  hasActiveExternalProfile?(profileDir: string): boolean;
  /** Run `fn` under exclusive profile custody for `profileDir`. Reuses this
   * broker's already-held profile operation guard (e.g. daemon election
   * `preAcquiredProfiles` or an active cell lease) when owned, and acquires/
   * releases `acquireProfileOperationGuard(profileDir)` otherwise (throwing
   * `ProfileBusyError` if a competing owner holds the guard). */
  withProfileOperationLease?<T>(profileDir: string, fn: () => T): T;
  /** Default idle TTL (ms) for ephemeral sessions when callers omit an override. */
  readonly defaultEphemeralIdleTtlMs?: number;
  /** Pin an ephemeral session against idle reaping while a ceremony or `page.share` handoff is active. Returns an idempotent unpin function. */
  pinSession?(
    browser: BrowserController,
    kind: SessionReapPinKind,
    pinId?: string,
  ): () => void;
  /** Record activity on a session so its ephemeral idle TTL resets. */
  touchSession?(browser: BrowserController): void;
  /** True when the session currently holds an active ceremony or share pin. */
  isSessionPinned?(browser: BrowserController): boolean;
  cleanupAdmission(sessionId: string): Promise<boolean>;
  orphanAdmission(sessionId: string): Promise<void>;
  orphan(browser: BrowserController): Promise<void>;
  release(browser: BrowserController, beforeRelease?: () => Promise<void>): Promise<void>;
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
