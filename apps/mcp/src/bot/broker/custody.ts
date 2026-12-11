import type { BrowserController } from "../browser.js";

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
  /** True when this custody pool currently owns an active browser or pending
   * session on `profileDir` (used to prevent cross-driver profile collisions). */
  hasActiveProfile?(profileDir: string): boolean;
  /** Run `fn` under exclusive profile custody for `profileDir`. Reuses this
   * broker's already-held profile operation guard (e.g. daemon election
   * `preAcquiredProfiles` or an active cell lease) when owned, and acquires/
   * releases `acquireProfileOperationGuard(profileDir)` otherwise (throwing
   * `ProfileBusyError` if a competing owner holds the guard). */
  withProfileOperationLease?<T>(profileDir: string, fn: () => T): T;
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
