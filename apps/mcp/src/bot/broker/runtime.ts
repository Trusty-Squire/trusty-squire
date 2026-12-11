import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { brokerAccountBindingPath } from "./account-binding.js";
import { brokerAdmissionId } from "./admission-context.js";
import { BrowserController } from "../browser.js";
import { createOperatorBrowserMarker } from "../browser-launch-marker.js";
import { linuxBrowserUsesScope, stopBrowserScope } from "../browser-scope.js";
import { IdentityRuntime } from "../identity-runtime.js";
import {
  acquireProfileOperationGuard,
  CHROME_PROFILE_DIR,
  findMarkedProfileProcesses,
  markedProfileProcessIdentity,
  processBirthIdentity,
  processBirthIdentityState,
  processHasOperatorMarker,
  PROFILE_BUSY_MESSAGE,
  ProfileBusyError,
  profileDeviceIdentity,
  profilePathIdentity,
  profileProcessIdentity,
  profileProcessIdentityState,
  readLockHolder,
  readProcessStartTime,
  resolveNamedProfileDir,
  signalProfileProcess,
  validateNamedProfileSlug,
  type LockHolder,
  type ProcessIdentityState,
  type ProcessInspectionDeps,
  type ProcessStartTimeRead,
  type ProfileOperationLease,
  type ProfileProcessIdentity,
} from "../profile.js";
import type {
  BrokerAcquireOptions,
  BrokerBrowserCustody,
  ExternalBrowserCellAcquireOptions,
  ExternalBrowserCellHandle,
  ExternalBrowserCellLiveHandle,
  ExternalBrowserProcessHandle,
  SessionReapPinKind,
} from "./custody.js";
import { BrokerRefusal } from "./refusal.js";

export const DEFAULT_EPHEMERAL_IDLE_TTL_MS = 10 * 60_000;
/** Upper bound strictly under Node's 32-bit signed `setTimeout` overflow limit (2^31 - 1 ms). */
export const MAX_EPHEMERAL_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const PROFILE_BROKER_OWNER_FILE = ".trusty-squire-broker-owner.json";

export interface ProfileBrokerOwnerMetadata {
  version: 1;
  host: string;
  pid: number;
  start_time: string;
  /** Unique launch marker written atomically BEFORE Chrome spawns so a crash during startup is recoverable. */
  launch_marker?: string;
  chrome?: ProfileProcessIdentity;
  updated_at: string;
}

export interface StaleProfileFenceDeps {
  readStartTime?: (pid: number) => ProcessStartTimeRead;
  readLockHolder?: (profileDir: string) => LockHolder | null;
  identityState?: (identity: ProfileProcessIdentity, profileDir: string) => ProcessIdentityState;
  hasLaunchMarker?: (pid: number, marker: string) => ProcessIdentityState;
  identityForPid?: (pid: number, profileDir: string) => ProfileProcessIdentity | null;
  findMarkedProcesses?: (profileDir: string, marker: string) => ProfileProcessIdentity[];
  processInspection?: ProcessInspectionDeps;
  kill?: (pid: number, signal: NodeJS.Signals) => unknown;
  nowHost?: string;
  currentPid?: number;
  gracefulExitTimeoutMs?: number;
  forceExitTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface StaleProfileFenceResult {
  fencedStaleMetadata: boolean;
  fencedStaleSingletonLock: boolean;
  signalledOrphanChrome: boolean;
}

async function waitForOrphanChromeExit(
  checkExited: () => boolean,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  if (checkExited()) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, Math.max(1, pollIntervalMs));
      timer.unref?.();
    });
    if (checkExited()) return true;
  }
  return checkExited();
}

/**
 * Reuse `profile.ts` process-identity verification to fence any stale broker
 * metadata or dead Chrome lock on a durable profile before launch, while
 * refusing with typed `profile_busy` whenever a live foreign Chrome or live
 * competing broker owns the profile.
 */
export async function fenceStaleProfileOwner(
  profileDir: string,
  deps: StaleProfileFenceDeps = {},
): Promise<StaleProfileFenceResult> {
  const host = deps.nowHost ?? hostname();
  const currentPid = deps.currentPid ?? process.pid;
  const readHolder = deps.readLockHolder ?? readLockHolder;
  const gracefulTimeoutMs = deps.gracefulExitTimeoutMs ?? 5_000;
  const forceTimeoutMs = deps.forceExitTimeoutMs ?? 3_000;
  const pollIntervalMs = deps.pollIntervalMs ?? 50;
  const ownerFile = join(profileDir, PROFILE_BROKER_OWNER_FILE);
  let fencedStaleMetadata = false;
  let signalledOrphanChrome = false;

  try {
    const raw = await readFile(ownerFile, "utf8");
    let parsed: ProfileBrokerOwnerMetadata | null = null;
    try {
      const candidate = JSON.parse(raw) as Partial<ProfileBrokerOwnerMetadata>;
      if (
        candidate !== null &&
        typeof candidate === "object" &&
        candidate.version === 1 &&
        typeof candidate.host === "string" &&
        typeof candidate.pid === "number" &&
        typeof candidate.start_time === "string"
      ) {
        parsed = candidate as ProfileBrokerOwnerMetadata;
      }
    } catch {
      parsed = null;
    }

    if (parsed === null) {
      await rm(ownerFile, { force: true }).catch(() => undefined);
      fencedStaleMetadata = true;
    } else if (parsed.host !== host) {
      throw new BrokerRefusal(
        "profile_busy",
        `Profile is owned by another host (${parsed.host})`,
      );
    } else if (parsed.pid !== currentPid) {
      const birthState = processBirthIdentityState(
        { pid: parsed.pid, start_time: parsed.start_time },
        deps.readStartTime ??
          (deps.processInspection !== undefined
            ? (pid) => readProcessStartTime(pid, deps.processInspection)
            : undefined),
      );
      if (birthState === "matching") {
        throw new BrokerRefusal("profile_busy", PROFILE_BUSY_MESSAGE);
      }
      if (birthState === "unknown") {
        throw new BrokerRefusal(
          "profile_busy",
          "Cannot prove previous broker owner exited; refusing to take over profile",
        );
      }
      // Confirmed stale (dead/recycled) prior broker: fence its orphaned Chrome
      // (either recorded by identity or proved via its pre-spawn `launch_marker`)
      // and wait for proven exit before reopening the profile.
      const orphanCandidates = new Map<number, ProfileProcessIdentity>();
      if (parsed.chrome !== undefined) {
        const chromeWithMarker =
          parsed.launch_marker !== undefined && parsed.chrome.process_marker === undefined
            ? { ...parsed.chrome, process_marker: parsed.launch_marker }
            : parsed.chrome;
        orphanCandidates.set(chromeWithMarker.pid, chromeWithMarker);
      }
      if (parsed.launch_marker !== undefined) {
        const marker = parsed.launch_marker;
        if (
          deps.identityState === undefined &&
          deps.processInspection === undefined &&
          linuxBrowserUsesScope()
        ) {
          await stopBrowserScope(profileDir).catch(() => undefined);
        }
        const liveHolder = readHolder(profileDir);
        if (
          liveHolder !== null &&
          !liveHolder.stale &&
          !orphanCandidates.has(liveHolder.pid)
        ) {
          if (deps.hasLaunchMarker === undefined && deps.identityForPid === undefined) {
            const bound = markedProfileProcessIdentity(
              liveHolder.pid,
              profileDir,
              marker,
              deps.processInspection,
            );
            if (bound.state === "matching") {
              orphanCandidates.set(bound.identity.pid, bound.identity);
            } else if (bound.state === "unknown" && parsed.chrome === undefined) {
              throw new BrokerRefusal(
                "profile_busy",
                "Cannot verify whether the live Chrome on this profile belonged to the crashed broker",
              );
            }
          } else {
            const markerState =
              deps.hasLaunchMarker?.(liveHolder.pid, marker) ??
              processHasOperatorMarker(liveHolder.pid, marker, deps.processInspection);
            if (markerState === "matching") {
              const holderIdentity =
                deps.identityForPid?.(liveHolder.pid, profileDir) ??
                profileProcessIdentity(liveHolder.pid, profileDir, deps.processInspection);
              if (holderIdentity !== null) {
                orphanCandidates.set(holderIdentity.pid, {
                  ...holderIdentity,
                  process_marker: marker,
                });
              }
            } else if (markerState === "unknown" && parsed.chrome === undefined) {
              throw new BrokerRefusal(
                "profile_busy",
                "Cannot verify whether the live Chrome on this profile belonged to the crashed broker",
              );
            }
          }
        }
        const markedProcs =
          deps.findMarkedProcesses !== undefined
            ? deps.findMarkedProcesses(profileDir, marker)
            : findMarkedProfileProcesses(profileDir, marker, deps.processInspection);
        for (const proc of markedProcs) {
          if (!orphanCandidates.has(proc.pid)) {
            orphanCandidates.set(
              proc.pid,
              proc.process_marker === undefined ? { ...proc, process_marker: marker } : proc,
            );
          }
        }
      }

      for (const chromeIdentity of orphanCandidates.values()) {
        const checkChromeState = (): ProcessIdentityState =>
          deps.identityState?.(chromeIdentity, profileDir) ??
          profileProcessIdentityState(chromeIdentity, profileDir, {}, deps.processInspection);
        const isOrphanExited = (): boolean => {
          const state = checkChromeState();
          if (state !== "stale") return false;
          const lockHolder = readHolder(profileDir);
          return (
            lockHolder === null ||
            lockHolder.stale ||
            lockHolder.pid !== chromeIdentity.pid
          );
        };
        const sendChromeSignal = (signal: NodeJS.Signals): boolean => {
          if (deps.identityState !== undefined && deps.kill !== undefined) {
            if (checkChromeState() !== "matching") return false;
            try {
              deps.kill(chromeIdentity.pid, signal);
              return true;
            } catch {
              return false;
            }
          }
          return signalProfileProcess(
            chromeIdentity,
            profileDir,
            signal,
            deps.kill,
            deps.processInspection,
          );
        };

        const initialChromeState = checkChromeState();
        if (initialChromeState === "unknown") {
          throw new BrokerRefusal(
            "profile_busy",
            "Cannot prove orphaned Chrome from crashed broker exited; refusing to reopen profile",
          );
        }
        if (initialChromeState === "matching") {
          if (
            deps.identityState === undefined &&
            deps.processInspection === undefined &&
            linuxBrowserUsesScope()
          ) {
            await stopBrowserScope(profileDir).catch(() => undefined);
          }
          signalledOrphanChrome = sendChromeSignal("SIGINT") || signalledOrphanChrome;
          let exited = await waitForOrphanChromeExit(
            isOrphanExited,
            gracefulTimeoutMs,
            pollIntervalMs,
          );
          if (!exited) {
            signalledOrphanChrome = sendChromeSignal("SIGKILL") || signalledOrphanChrome;
            exited = await waitForOrphanChromeExit(
              isOrphanExited,
              forceTimeoutMs,
              pollIntervalMs,
            );
          }
          if (!exited) {
            throw new BrokerRefusal(
              "profile_busy",
              "Orphaned Chrome from crashed broker did not exit; refusing to reopen profile",
            );
          }
        }
      }
      await rm(ownerFile, { force: true }).catch(() => undefined);
      fencedStaleMetadata = true;
    }
  } catch (error) {
    if (error instanceof BrokerRefusal) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const holder = readHolder(profileDir);
  if (holder !== null && !holder.stale) {
    throw new BrokerRefusal("profile_busy", PROFILE_BUSY_MESSAGE);
  }
  const fencedStaleSingletonLock = holder !== null && holder.stale;

  return {
    fencedStaleMetadata,
    fencedStaleSingletonLock,
    signalledOrphanChrome,
  };
}

export async function writeProfileBrokerOwnerMetadata(
  profileDir: string,
  opts?: ProfileProcessIdentity | { chrome?: ProfileProcessIdentity; launchMarker?: string },
): Promise<void> {
  const birth = processBirthIdentity(process.pid);
  if (birth === null) return;
  const chrome =
    opts !== undefined && "pid" in opts ? opts : (opts?.chrome ?? undefined);
  const launchMarker =
    opts !== undefined && !("pid" in opts) ? opts.launchMarker : chrome?.process_marker;
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const payload: ProfileBrokerOwnerMetadata = {
    version: 1,
    host: hostname(),
    pid: birth.pid,
    start_time: birth.start_time,
    ...(launchMarker !== undefined ? { launch_marker: launchMarker } : {}),
    ...(chrome !== undefined ? { chrome } : {}),
    updated_at: new Date().toISOString(),
  };
  const ownerFile = join(profileDir, PROFILE_BROKER_OWNER_FILE);
  const tmpFile = join(
    profileDir,
    `${PROFILE_BROKER_OWNER_FILE}.tmp.${process.pid}.${randomUUID()}`,
  );
  try {
    await writeFile(tmpFile, JSON.stringify(payload), { mode: 0o600 });
    await rename(tmpFile, ownerFile);
  } catch (error) {
    await rm(tmpFile, { force: true }).catch(() => undefined);
    throw error;
  }
}

interface EphemeralReapEntry {
  readonly id: string;
  readonly idleTtlMs: number;
  lastActivityAt: number;
  readonly ceremonyPins: Set<string>;
  readonly sharePins: Set<string>;
  reapDeferred: boolean;
  reaping: boolean;
  reaped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  readonly onReap: () => Promise<void>;
}

/**
 * Deterministic ceremony- and live-share-aware idle reaper for disposable
 * ephemeral sessions and contexts. Defers reaping whenever a ceremony pin or
 * `page.share` pin is held, and reaps deterministically once all pins clear.
 */
export class EphemeralIdleReaper {
  private readonly entries = new Map<string, EphemeralReapEntry>();

  register(
    id: string,
    opts: { idleTtlMs?: number; onReap: () => Promise<void> },
  ): void {
    this.unregister(id);
    const rawTtl = opts.idleTtlMs ?? DEFAULT_EPHEMERAL_IDLE_TTL_MS;
    if (!Number.isFinite(rawTtl) || rawTtl < 1 || rawTtl > MAX_EPHEMERAL_IDLE_TTL_MS) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Ephemeral idle TTL must be between 1 and ${MAX_EPHEMERAL_IDLE_TTL_MS} ms`,
      );
    }
    const idleTtlMs = Math.floor(rawTtl);
    const entry: EphemeralReapEntry = {
      id,
      idleTtlMs,
      lastActivityAt: Date.now(),
      ceremonyPins: new Set(),
      sharePins: new Set(),
      reapDeferred: false,
      reaping: false,
      reaped: false,
      timer: null,
      onReap: opts.onReap,
    };
    this.entries.set(id, entry);
    this.schedule(entry, idleTtlMs);
  }

  private schedule(entry: EphemeralReapEntry, delayMs: number): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.reaped) return;
    const boundedDelay = Math.min(MAX_EPHEMERAL_IDLE_TTL_MS, Math.max(1, delayMs));
    const timer = setTimeout(() => {
      entry.timer = null;
      void this.tryReap(entry.id);
    }, boundedDelay);
    timer.unref?.();
    entry.timer = timer;
  }

  touch(id: string): void {
    const entry = this.entries.get(id);
    if (entry === undefined || entry.reaped) return;
    entry.lastActivityAt = Date.now();
    entry.reapDeferred = false;
    this.schedule(entry, entry.idleTtlMs);
  }

  pin(id: string, kind: SessionReapPinKind, pinId: string = randomUUID()): () => void {
    const entry = this.entries.get(id);
    if (entry === undefined || entry.reaped) {
      return () => undefined;
    }
    const targetSet = kind === "ceremony" ? entry.ceremonyPins : entry.sharePins;
    targetSet.add(pinId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      targetSet.delete(pinId);
      if (entry.reaped || entry.reaping) return;
      if (entry.ceremonyPins.size === 0 && entry.sharePins.size === 0) {
        const elapsed = Date.now() - entry.lastActivityAt;
        if (entry.reapDeferred || elapsed >= entry.idleTtlMs) {
          void this.tryReap(id);
        } else if (entry.timer === null) {
          this.schedule(entry, Math.max(1, entry.idleTtlMs - elapsed));
        }
      }
    };
  }

  isPinned(id: string): boolean {
    const entry = this.entries.get(id);
    if (entry === undefined || entry.reaped) return false;
    return entry.ceremonyPins.size > 0 || entry.sharePins.size > 0;
  }

  isDeferred(id: string): boolean {
    return this.entries.get(id)?.reapDeferred === true;
  }

  has(id: string): boolean {
    const entry = this.entries.get(id);
    return entry !== undefined && !entry.reaped;
  }

  async tryReap(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry === undefined || entry.reaped || entry.reaping) return false;
    if (entry.ceremonyPins.size > 0 || entry.sharePins.size > 0) {
      entry.reapDeferred = true;
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      return false;
    }
    const elapsed = Date.now() - entry.lastActivityAt;
    if (!entry.reapDeferred && elapsed < entry.idleTtlMs) {
      this.schedule(entry, Math.max(1, entry.idleTtlMs - elapsed));
      return false;
    }
    entry.reaping = true;
    entry.reaped = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.entries.delete(id);
    await entry.onReap().catch(() => undefined);
    return true;
  }

  unregister(id: string): void {
    const entry = this.entries.get(id);
    if (entry === undefined) return;
    entry.reaped = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.entries.delete(id);
  }

  closeAll(): void {
    for (const entry of this.entries.values()) {
      entry.reaped = true;
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    this.entries.clear();
  }
}

interface Settings {
  profileDir: string;
  proxyUrl?: string;
  background?: boolean;
}

function launchModeCompatible(live: Settings, requested: Settings): boolean {
  // An explicit background request must never attach to a headed Chrome window.
  if (requested.background === true) return live.background === true;
  // An explicit headed request requires a headed Chrome window.
  if (requested.background === false) return live.background !== true;
  // Omitted `background` (legacy client or identity-neutral connect ceremony)
  // shares whichever launch mode is already live on the profile.
  return true;
}

export interface BrokerRuntimeOptions {
  onBrowserLaunching?: (profileDir: string, owner: BrowserController) => Promise<void> | void;
  onChromeSpawned?: (
    profileDir: string,
    identity: ProfileProcessIdentity,
    launchMarker?: string,
  ) => Promise<void> | void;
  onBrowserStarted?: (profileDir: string, owner: BrowserController) => Promise<void> | void;
}

/**
 * Single authoritative account-binding validator for durable Chrome profiles
 * (used by both legacy `BrokerRuntime` and Squirewright broker admission).
 * Throws `BrokerRefusal("account_mismatch")` on a different account OR any
 * unsupported binding schema version.
 */
export async function assertProfileAccountBinding(
  profileDir: string,
  accountId: string,
): Promise<void> {
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const bindingPath = brokerAccountBindingPath(profileDir);
  try {
    await writeFile(bindingPath, JSON.stringify({ version: 1, accountId }), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const binding = JSON.parse(await readFile(bindingPath, "utf8")) as {
      version?: unknown;
      accountId?: unknown;
    };
    if (binding.version !== 1 || binding.accountId !== accountId) {
      throw new BrokerRefusal("account_mismatch", "Profile is enrolled to a different account");
    }
  }
}

/** Physical custody belongs to the broker. The otherwise-unused root controller
 * configures the context once and never becomes an operate session.
 *
 * The runtime holds no account: the profile's binding is written and checked
 * from the account a call names (see bindAccount), so a broker can serve the
 * enrollment ceremony before any account exists. */
export class BrokerRuntime implements BrokerBrowserCustody {
  private readonly onBrowserLaunching?: (
    profileDir: string,
    owner: BrowserController,
  ) => Promise<void> | void;
  private readonly onChromeSpawned?: (
    profileDir: string,
    identity: ProfileProcessIdentity,
    launchMarker?: string,
  ) => Promise<void> | void;
  private readonly onBrowserStarted?: (
    profileDir: string,
    owner: BrowserController,
  ) => Promise<void> | void;
  private readonly runtimeIdentity = new IdentityRuntime<BrowserController, Settings>({
    settingsCompatible: (live, requested) =>
      live.profileDir === requested.profileDir &&
      live.proxyUrl === requested.proxyUrl &&
      launchModeCompatible(live, requested),
  });
  private readonly sessions = new Map<BrowserController, () => void>();
  private readonly admissionIds = new Map<BrowserController, string>();
  private readonly pendingAdmissions = new Map<string, number>();
  private readonly releases = new Map<BrowserController, Promise<void>>();
  private readonly releaseHooks = new Map<BrowserController, Set<() => Promise<void>>>();
  private readonly provenClosed = new WeakSet<BrowserController>();
  private readonly ephemeralIds = new Map<BrowserController, string>();
  private readonly ephemeralReaper = new EphemeralIdleReaper();
  private claimedProfile: string | undefined;
  private owner: BrowserController | undefined;
  private closing = false;
  private recycling = false;
  private pending = 0;

  constructor(options: BrokerRuntimeOptions = {}) {
    if (options.onBrowserLaunching !== undefined) {
      this.onBrowserLaunching = options.onBrowserLaunching;
    }
    if (options.onChromeSpawned !== undefined) {
      this.onChromeSpawned = options.onChromeSpawned;
    }
    if (options.onBrowserStarted !== undefined) {
      this.onBrowserStarted = options.onBrowserStarted;
    }
  }

  claimProfile(profileDir = CHROME_PROFILE_DIR): void {
    const identity = profilePathIdentity(profileDir);
    if (this.claimedProfile !== undefined && this.claimedProfile !== identity)
      throw new BrokerRefusal("incompatible_runtime", "Broker is pinned to one physical profile");
    this.claimedProfile = identity;
  }

  /**
   * Bind the physical profile to the account a call named. Called before every
   * acquire that acts as an account, so the check holds for a browser that is
   * already live as well as for the launch that creates it. A call that names
   * no account (the enrollment ceremony) touches nothing: the profile's
   * binding is written the first time a call acts as one.
   */
  private async bindAccount(profileDir: string, accountId: string): Promise<void> {
    await assertProfileAccountBinding(profileDir, accountId);
  }

  async acquire(
    options: BrokerAcquireOptions,
    accountId?: string,
  ): Promise<{
    browser: BrowserController;
    profileDir: string;
    profile?: string;
    ephemeral?: boolean;
  }> {
    if (this.closing) throw new BrokerRefusal("maintenance", "Identity cell is draining");
    // Distinct from incompatible_runtime: that code means "not now, finish the
    // sessions pinning this identity". This is a standing configuration choice
    // no retry can clear.
    if ((process.env.BOT_CDP_ENDPOINT ?? "").trim() !== "")
      throw new BrokerRefusal(
        "external_browser",
        "Broker requires a locally owned browser; BOT_CDP_ENDPOINT names an external Chrome",
      );
    // A dead shared Chrome takes every live session with it. Forget the dead
    // tab families and relaunch on the same persistent profile before serving
    // the next start, instead of handing out pages from a dead browser.
    if (this.browserLost()) await this.recycleLostBrowser();
    const profileDir = profilePathIdentity(options.profileDir ?? CHROME_PROFILE_DIR);
    if (accountId !== undefined) await this.bindAccount(profileDir, accountId);
    const settings: Settings = {
      profileDir,
      ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
      ...(options.background === undefined ? {} : { background: options.background }),
    };
    if (this.recycling || this.runtimeIdentity.requestsIncompatibleIdentity(settings)) {
      if (this.recycling)
        throw new BrokerRefusal(
          "incompatible_runtime",
          "A proxy/identity recycle is already in progress; retry operate_start",
        );
      if (this.sessions.size > 0 || this.pending > 0 || this.externalAttachments > 0)
        throw new BrokerRefusal(
          "incompatible_runtime",
          "A proxy or identity change requires no other active sessions on the broker " +
            "profile. Finish or close every active session first, then retry with the " +
            "new proxy; the shared Chrome is recycled in-band without killing the broker.",
        );
      this.recycling = true;
      try {
        await this.recycleIdentity();
      } finally {
        this.recycling = false;
      }
      if (this.closing) throw new BrokerRefusal("maintenance", "Identity cell is draining");
    }
    const admissionId = brokerAdmissionId();
    if (admissionId !== undefined)
      this.pendingAdmissions.set(admissionId, (this.pendingAdmissions.get(admissionId) ?? 0) + 1);
    this.pending++;
    try {
      const acquired = await this.runtimeIdentity.acquire(settings, async (settings) => {
        this.claimProfile(settings.profileDir);
        try {
          await mkdir(settings.profileDir, { recursive: true, mode: 0o700 });
          const owner = new BrowserController(settings);
          this.owner = owner;
          if (typeof owner.setOnChromeSpawned === "function" && this.onChromeSpawned !== undefined) {
            const onSpawned = this.onChromeSpawned;
            owner.setOnChromeSpawned(async (identity) => {
              await onSpawned(
                settings.profileDir,
                identity,
                typeof owner.operatorBrowserMarker === "function"
                  ? owner.operatorBrowserMarker()
                  : identity.process_marker,
              );
            });
          }
          await this.onBrowserLaunching?.(settings.profileDir, owner);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              owner.start(),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () =>
                    reject(new BrokerRefusal("launch_timeout", "Broker browser launch timed out")),
                  Number(process.env.BOT_START_TIMEOUT_MS) || 600_000,
                );
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          await this.onBrowserStarted?.(settings.profileDir, owner);
          return owner;
        } catch (error) {
          const closed =
            this.owner === undefined ||
            (await this.owner.close({ cancelStart: true }).catch(() => "unknown")) === "closed";
          if (closed) {
            this.owner = undefined;
          } else this.closing = true;
          throw error;
        }
      });
      let browser: BrowserController;
      try {
        if (this.closing) throw new BrokerRefusal("maintenance", "Identity cell is draining");
        browser =
          options.ephemeral === true
            ? await BrowserController.attachEphemeralContext(acquired.handle, options)
            : await BrowserController.attachSessionPage(acquired.handle, options);
      } catch (error) {
        acquired.releaseTabs();
        throw error;
      }
      this.sessions.set(browser, acquired.releaseTabs);
      if (admissionId !== undefined) this.admissionIds.set(browser, admissionId);
      if (options.ephemeral === true) {
        const ephemeralId = `eph_${randomUUID()}`;
        this.ephemeralIds.set(browser, ephemeralId);
        this.ephemeralReaper.register(ephemeralId, {
          ...(options.ephemeralIdleTtlMs !== undefined
            ? { idleTtlMs: options.ephemeralIdleTtlMs }
            : {}),
          onReap: async () => {
            this.ephemeralIds.delete(browser);
            // Fence the broker actor & REPL bridge and drain/abort admitted work
            // BEFORE closing the browser context so no RPC can be admitted while
            // teardown is pending.
            if (options.onEphemeralReaped !== undefined) {
              await options.onEphemeralReaped();
            }
            await this.release(browser).catch(() => undefined);
          },
        });
      }
      return {
        browser,
        profileDir,
        ...(options.profile !== undefined ? { profile: options.profile } : {}),
        ...(options.ephemeral === true ? { ephemeral: true } : {}),
      };
    } catch (error) {
      // Chrome's SingletonLock refuses with a plain ProfileBusyError. Preserve
      // that cause on the wire as profile_busy.
      if (error instanceof ProfileBusyError) throw new BrokerRefusal("profile_busy", error.message);
      throw error;
    } finally {
      this.pending--;
      if (admissionId !== undefined) {
        const count = (this.pendingAdmissions.get(admissionId) ?? 1) - 1;
        if (count === 0) this.pendingAdmissions.delete(admissionId);
        else this.pendingAdmissions.set(admissionId, count);
      }
    }
  }

  pinSession(
    browser: BrowserController,
    kind: SessionReapPinKind,
    pinId?: string,
  ): () => void {
    const ephemeralId = this.ephemeralIds.get(browser);
    if (ephemeralId === undefined) return () => undefined;
    return this.ephemeralReaper.pin(ephemeralId, kind, pinId);
  }

  touchSession(browser: BrowserController): void {
    const ephemeralId = this.ephemeralIds.get(browser);
    if (ephemeralId !== undefined) {
      this.ephemeralReaper.touch(ephemeralId);
    }
  }

  isSessionPinned(browser: BrowserController): boolean {
    const ephemeralId = this.ephemeralIds.get(browser);
    return ephemeralId !== undefined && this.ephemeralReaper.isPinned(ephemeralId);
  }

  ownsBrowser(browser: BrowserController): boolean {
    return this.sessions.has(browser) || this.releases.has(browser) || this.provenClosed.has(browser);
  }

  /** The proxy the shared browser is currently live (or launching) under,
   * or undefined when none is live or the browser runs bare. Serves the
   * identity-neutral ceremony open: an opener that asks to adopt the live
   * identity reuses this instead of requesting a bare one. */
  liveProxyUrl(): string | undefined {
    return this.runtimeIdentity.liveSettings()?.proxyUrl;
  }

  private externalAttachments = 0;

  /** Live CDP WebSocket endpoint of the running legacy Chrome, if exposed. */
  liveCdpEndpoint(): string | undefined {
    if (this.owner === undefined || !this.owner.isConnected()) return undefined;
    return this.owner.cdpEndpoint ?? undefined;
  }

  /** Pin this runtime against in-band identity recycle while an attached Squirewright session uses it. */
  retainExternalAttachment(): () => void {
    this.externalAttachments += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.externalAttachments = Math.max(0, this.externalAttachments - 1);
    };
  }

  /**
   * Atomically validate account binding + proxy compatibility, resolve the live
   * CDP endpoint, and pin this runtime against in-band identity recycle so an
   * external CDP driver (Squirewright) can join safely. Returns `null` when
   * this runtime has no active legacy browser.
   */
  async joinForExternalCdp(
    profileDir: string,
    options: { proxyUrl?: string },
    accountId?: string,
  ): Promise<{ cdpEndpoint: string; profileDir: string; release: () => void } | null> {
    if (this.closing) throw new BrokerRefusal("maintenance", "Identity cell is draining");
    if (this.recycling) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "A proxy/identity recycle is already in progress; retry open",
      );
    }
    if (!this.hasActiveUsage()) return null;
    if (accountId !== undefined) {
      await this.bindAccount(profileDir, accountId);
    }
    // Re-check custody state synchronously right before selecting and pinning
    // the endpoint so an in-flight drain or recycle that began during `bindAccount`
    // is never pinned.
    if (this.closing) throw new BrokerRefusal("maintenance", "Identity cell is draining");
    if (this.recycling) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "A proxy/identity recycle is already in progress; retry open",
      );
    }
    if (!this.hasActiveUsage()) return null;
    const liveProxy = this.liveProxyUrl();
    if (
      options.proxyUrl !== undefined &&
      options.proxyUrl.trim().length > 0 &&
      options.proxyUrl !== liveProxy
    ) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "Profile already has an active legacy browser session with a different proxy configuration",
      );
    }
    const cdpEndpoint = this.liveCdpEndpoint();
    if (cdpEndpoint === undefined) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "Profile already has an active legacy browser session without an attachable CDP endpoint; close it before opening a Squirewright session on the same profile",
      );
    }
    const release = this.retainExternalAttachment();
    return { cdpEndpoint, profileDir, release };
  }

  async joinProfileForExternalCdp(
    options: { profileDir?: string; profile?: string; proxyUrl?: string },
    accountId?: string,
  ): Promise<{ cdpEndpoint: string; profileDir: string; release: () => void } | null> {
    const profileDir = profilePathIdentity(options.profileDir ?? CHROME_PROFILE_DIR);
    return await this.joinForExternalCdp(profileDir, options, accountId);
  }

  /** True when this profile runtime currently holds an active browser or open. */
  hasActiveUsage(): boolean {
    return (
      this.sessions.size > 0 ||
      this.pending > 0 ||
      this.externalAttachments > 0 ||
      (this.owner !== undefined && this.owner.isConnected())
    );
  }

  /** Clean IN-BAND identity recycle for a compatible-profile settings change
   * (notably a new proxy): prove the live Chrome closed, release the profile
   * browser, then forget so the next acquire launches fresh. The broker process
   * stays up; the persistent profile — enrollment and Google login cookies —
   * lives on disk and survives the close. Callers must have proven no other
   * active sessions first; recycling under live siblings would yank the
   * shared Chrome out from under them. */
  private async recycleIdentity(): Promise<void> {
    if (this.owner !== undefined) {
      const closed = await this.owner.close().catch(() => "unknown" as const);
      if (closed !== "closed") {
        const forced = await this.owner
          .forceCloseOwnedProcessTree()
          .catch(() => "unknown" as const);
        if (forced !== "closed")
          throw new BrokerRefusal(
            "cleanup_unknown",
            "Previous broker browser did not close; the proxy/identity change was not applied",
          );
      }
    }
    this.owner = undefined;
    this.runtimeIdentity.forgetAfterShutdown();
  }

  /** Drop the tab bookkeeping of a browser that died underneath its sessions
   * and prove it is gone before the next launch may reclaim the profile. */
  private async recycleLostBrowser(): Promise<void> {
    for (const release of [...this.sessions.values()]) release();
    this.sessions.clear();
    this.admissionIds.clear();
    this.ephemeralIds.clear();
    this.ephemeralReaper.closeAll();
    if (this.owner !== undefined) {
      const closed =
        (await this.owner.close().catch(() => "unknown" as const)) === "closed" ||
        (await this.owner.forceCloseOwnedProcessTree().catch(() => "unknown" as const)) ===
          "closed";
      if (!closed)
        throw new BrokerRefusal(
          "cleanup_unknown",
          "Lost broker browser did not close; refusing to relaunch over the shared profile",
        );
    }
    this.owner = undefined;
    this.runtimeIdentity.forgetAfterShutdown();
  }

  async cleanupAdmission(sessionId: string): Promise<boolean> {
    if (this.pendingAdmissions.has(sessionId)) return false;
    for (const [browser, id] of this.admissionIds) {
      if (id === sessionId) await this.release(browser);
    }
    // An incomplete physical launch retains the profile until process closure
    // is independently proven. Successful siblings must never be closed here.
    if (this.closing && this.sessions.size === 0) return await this.close();
    return !this.closing;
  }

  async orphanAdmission(sessionId: string): Promise<void> {
    if (this.pendingAdmissions.has(sessionId)) return;
    await Promise.all(
      [...this.admissionIds]
        .filter(([, id]) => id === sessionId)
        .map(async ([browser]) => await this.orphan(browser)),
    );
  }

  async orphan(browser: BrowserController): Promise<void> {
    const release = this.sessions.get(browser);
    if (release === undefined) return;
    const ephemeralId = this.ephemeralIds.get(browser);
    if (ephemeralId !== undefined) {
      this.ephemeralReaper.unregister(ephemeralId);
      this.ephemeralIds.delete(browser);
    }
    this.sessions.delete(browser);
    this.admissionIds.delete(browser);
    release();
  }

  async release(browser: BrowserController, beforeRelease?: () => Promise<void>): Promise<void> {
    const existing = this.releases.get(browser);
    if (existing !== undefined) {
      if (beforeRelease !== undefined) this.releaseHooks.get(browser)!.add(beforeRelease);
      return await existing;
    }
    const hooks = new Set<() => Promise<void>>();
    if (beforeRelease !== undefined) hooks.add(beforeRelease);
    this.releaseHooks.set(browser, hooks);
    const operation = this.releaseOnce(browser, hooks);
    this.releases.set(browser, operation);
    try {
      await operation;
    } finally {
      this.releases.delete(browser);
      this.releaseHooks.delete(browser);
    }
  }

  private async releaseOnce(
    browser: BrowserController,
    hooks: Set<() => Promise<void>>,
  ): Promise<void> {
    const release = this.sessions.get(browser);
    if (release === undefined) {
      if (hooks.size > 0 && !this.provenClosed.has(browser))
        throw new BrokerRefusal("cleanup_unknown", "No retained closure proof for this tab family");
      for (const hook of hooks) await hook();
      return;
    }
    const ephemeralId = this.ephemeralIds.get(browser);
    if (ephemeralId !== undefined) {
      this.ephemeralReaper.unregister(ephemeralId);
      this.ephemeralIds.delete(browser);
    }
    const state = await browser.closeOwnPagesOnly();
    if (state !== "closed") {
      // A tab that cannot close within its bound makes the shared browser
      // uncertain. Tear down its scope before another session can use it.
      await this.owner?.forceCloseOwnedProcessTree().catch(() => undefined);
      throw new BrokerRefusal("cleanup_unknown", "Tab family remains quarantined");
    }
    for (const hook of hooks) await hook();
    this.provenClosed.add(browser);
    this.sessions.delete(browser);
    this.admissionIds.delete(browser);
    release();
  }

  /** What custody itself can see, for the wire `status` fold. */
  custodyStatus(): { draining: boolean; ownsLiveBrowser: boolean } {
    return {
      draining: this.closing,
      ownsLiveBrowser: this.owner !== undefined && this.owner.isConnected(),
    };
  }

  browserLost(): boolean {
    return (
      this.owner !== undefined && !this.runtimeIdentity.isLaunching() && !this.owner.isConnected()
    );
  }

  // Active tab families on the shared Chrome. A proxy/identity recycle is only
  // safe while this is zero.
  activeSessionCount(): number {
    return this.sessions.size;
  }

  async close(): Promise<boolean> {
    // A failed close must undo only the `closing` THIS call set. The flag also
    // latches custody-unproven from the launch-failure path, where it is set
    // deliberately with an owner retained so no later acquire touches a profile
    // whose Chrome was never proven dead; clearing it unconditionally here
    // released that latch while the daemon still reported retaining custody.
    // Leaving a drain's own `closing` set is equally wrong — nothing would
    // ever clear it and the cell would refuse every session forever.
    // Restoring the prior value does both.
    if (this.pending > 0 || this.sessions.size > 0) return false;
    const priorClosing = this.closing;
    this.closing = true;
    this.ephemeralReaper.closeAll();
    if (
      this.owner !== undefined &&
      (await this.owner.close().catch(() => "unknown")) !== "closed"
    ) {
      if ((await this.owner.forceCloseOwnedProcessTree().catch(() => "unknown")) !== "closed") {
        this.closing = priorClosing;
        return false;
      }
    }
    this.owner = undefined;
    this.runtimeIdentity.forgetAfterShutdown();
    return true;
  }
}

export interface MultiProfileBrokerCustodyOptions {
  /** Default physical profile directory when `profile` is omitted (defaults to `CHROME_PROFILE_DIR`). */
  defaultProfileDir?: string;
  /** Optional root directory for named durable profiles (defaults to `~/.trusty-squire/profiles`). */
  profilesRootDir?: string;
  /** Physical profile paths whose exclusive OS SQLite lease is already held by the daemon process. */
  preAcquiredProfiles?: readonly string[];
  /** Optional default idle TTL in ms for ephemeral sessions. */
  defaultEphemeralIdleTtlMs?: number;
  /** Optional custom factory for per-profile runtime cells (used in unit tests). */
  createRuntime?: (profileDir: string) => BrokerRuntime;
  /** Optional custom OS lease acquirer (defaults to `acquireProfileOperationGuard`). */
  acquireProfileLease?: (profileDir: string) => ProfileOperationLease;
  /** Optional stale-owner fencer (defaults to `fenceStaleProfileOwner`). */
  fenceStaleOwner?: (profileDir: string) => Promise<StaleProfileFenceResult>;
}

interface ExternalCellState {
  readonly launchMarker: string;
  readonly launchAbort: AbortController;
  launchPromise: Promise<ExternalBrowserCellLiveHandle<unknown>>;
  live: ExternalBrowserCellLiveHandle<unknown> | null;
  spawnAttempted: boolean;
  spawnedProcess: ExternalBrowserProcessHandle | null;
  spawnedChrome: ProfileProcessIdentity | null;
  closeUnproven: boolean;
  refCount: number;
  background: boolean;
  proxyKey: string | null;
  initialPageClaimed: boolean;
}

interface ProfileCell {
  readonly key: string;
  readonly profileDir: string;
  readonly profileName?: string;
  readonly runtime: BrokerRuntime;
  readonly preAcquired: boolean;
  lease: ProfileOperationLease | null;
  prepared: boolean;
  preparePromise: Promise<void> | null;
  recordedChromePid: number | null;
  legacyReservations: number;
  externalCell: ExternalCellState | null;
  externalClosingPromise: Promise<void> | null;
}

async function awaitPromiseWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return await promise;
  if (signal.aborted) {
    throw new BrokerRefusal("cancelled", "Start cancelled");
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new BrokerRefusal("cancelled", "Start cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Multi-profile broker custody coordinator managing isolated per-profile
 * `BrokerRuntime` cells keyed by canonical `profileDeviceIdentity`.
 *
 * - Default profile (omitted `profile`, `ephemeral !== true`) routes to
 *   `defaultProfileDir` (`CHROME_PROFILE_DIR`) for 100% `1.2.xx` compatibility.
 * - Named durable profiles (`profile: "work"`, `"personal"`, ...) resolve under
 *   `~/.trusty-squire/profiles/<slug>`, each with its own `--user-data-dir`,
 *   exclusive OS SQLite lease, stale-broker fencing, and coalesced startup.
 * - Ephemeral sessions (`ephemeral: true`) attach a disposable isolated
 *   `BrowserContext` with ceremony/share-aware idle reaping.
 */
export class MultiProfileBrokerCustody implements BrokerBrowserCustody {
  private readonly defaultProfileDir: string;
  private readonly profilesRootDir?: string;
  private readonly preAcquiredKeys = new Set<string>();
  private readonly defaultEphemeralIdleTtlMs?: number;
  private readonly createRuntime: (profileDir: string) => BrokerRuntime;
  private readonly acquireProfileLease: (profileDir: string) => ProfileOperationLease;
  private readonly fenceStaleOwner: (profileDir: string) => Promise<StaleProfileFenceResult>;
  private readonly cells = new Map<string, ProfileCell>();
  private readonly browserCells = new Map<BrowserController, ProfileCell>();
  private closing = false;

  constructor(options: MultiProfileBrokerCustodyOptions = {}) {
    this.defaultProfileDir = profilePathIdentity(options.defaultProfileDir ?? CHROME_PROFILE_DIR);
    if (options.profilesRootDir !== undefined) {
      this.profilesRootDir = options.profilesRootDir;
    }
    for (const dir of options.preAcquiredProfiles ?? []) {
      this.preAcquiredKeys.add(profileDeviceIdentity(dir));
    }
    if (options.defaultEphemeralIdleTtlMs !== undefined) {
      this.defaultEphemeralIdleTtlMs = options.defaultEphemeralIdleTtlMs;
    }
    this.createRuntime =
      options.createRuntime ??
      (() =>
        new BrokerRuntime({
          onBrowserLaunching: async (dir, owner) => {
            await this.recordLaunchMarkerMetadata(dir, owner);
          },
          onChromeSpawned: async (dir, identity, launchMarker) => {
            await this.recordSpawnedChromeMetadata(dir, identity, launchMarker);
          },
          onBrowserStarted: async (dir, owner) => {
            await this.recordChromeOwnerMetadata(dir, owner);
          },
        }));
    this.acquireProfileLease = options.acquireProfileLease ?? acquireProfileOperationGuard;
    this.fenceStaleOwner = options.fenceStaleOwner ?? ((dir) => fenceStaleProfileOwner(dir));
    // Pre-create the default cell so `status`, `claimProfile`, and `liveProxyUrl`
    // behave identically to a single-profile `BrokerRuntime`.
    const defaultCell = this.getOrCreateCell(this.defaultProfileDir);
    defaultCell.runtime.claimProfile(this.defaultProfileDir);
  }

  private async recordLaunchMarkerMetadata(
    profileDir: string,
    owner: BrowserController,
  ): Promise<void> {
    const cell = this.cells.get(profileDeviceIdentity(profileDir));
    if (cell === undefined || (cell.lease === null && !cell.preAcquired)) return;
    const launchMarker =
      typeof owner.operatorBrowserMarker === "function" ? owner.operatorBrowserMarker() : undefined;
    await writeProfileBrokerOwnerMetadata(
      cell.profileDir,
      launchMarker !== undefined ? { launchMarker } : undefined,
    );
    cell.recordedChromePid = null;
  }

  private async recordSpawnedChromeMetadata(
    profileDir: string,
    identity: ProfileProcessIdentity,
    launchMarker?: string,
  ): Promise<void> {
    const cell = this.cells.get(profileDeviceIdentity(profileDir));
    if (cell === undefined || (cell.lease === null && !cell.preAcquired)) return;
    const marker = launchMarker ?? identity.process_marker;
    await writeProfileBrokerOwnerMetadata(cell.profileDir, {
      chrome: identity,
      ...(marker !== undefined ? { launchMarker: marker } : {}),
    });
    cell.recordedChromePid = identity.pid;
  }

  private async recordChromeOwnerMetadata(
    profileDir: string,
    browser: BrowserController,
  ): Promise<void> {
    const cell = this.cells.get(profileDeviceIdentity(profileDir));
    if (cell === undefined || (cell.lease === null && !cell.preAcquired)) return;
    const chromeIdentity =
      typeof browser.ownedProcessIdentity === "function"
        ? browser.ownedProcessIdentity()
        : null;
    if (chromeIdentity === null) return;
    if (cell.recordedChromePid === chromeIdentity.pid) return;
    const launchMarker =
      chromeIdentity.process_marker ??
      (typeof browser.operatorBrowserMarker === "function"
        ? browser.operatorBrowserMarker()
        : undefined);
    await writeProfileBrokerOwnerMetadata(cell.profileDir, {
      chrome: chromeIdentity,
      ...(launchMarker !== undefined ? { launchMarker } : {}),
    });
    cell.recordedChromePid = chromeIdentity.pid;
  }

  claimProfile(profileDir = this.defaultProfileDir): void {
    const resolved = profilePathIdentity(profileDir);
    const cell = this.getOrCreateCell(resolved);
    cell.runtime.claimProfile(resolved);
  }

  private resolveTargetProfile(options: BrokerAcquireOptions): {
    profileDir: string;
    profileName?: string;
  } {
    if (options.profile !== undefined && options.ephemeral === true) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "Cannot combine named durable profile with ephemeral: true",
      );
    }
    if (options.profile !== undefined) {
      const dir = resolveNamedProfileDir(
        options.profile,
        this.profilesRootDir !== undefined ? { profilesRootDir: this.profilesRootDir } : undefined,
      );
      return { profileDir: profilePathIdentity(dir), profileName: options.profile };
    }
    const dir = profilePathIdentity(options.profileDir ?? this.defaultProfileDir);
    return { profileDir: dir };
  }

  private getOrCreateCell(profileDir: string, profileName?: string): ProfileCell {
    const key = profileDeviceIdentity(profileDir);
    const existing = this.cells.get(key);
    if (existing !== undefined) {
      if (profileName !== undefined && existing.profileName !== profileName) {
        throw new BrokerRefusal(
          "invalid_profile",
          `Named profile "${profileName}" aliases an existing managed profile directory`,
        );
      }
      return existing;
    }
    const preAcquired = this.preAcquiredKeys.has(key);
    const runtime = this.createRuntime(profileDir);
    const cell: ProfileCell = {
      key,
      profileDir,
      ...(profileName !== undefined ? { profileName } : {}),
      runtime,
      preAcquired,
      lease: null,
      prepared: preAcquired,
      preparePromise: null,
      recordedChromePid: null,
      legacyReservations: 0,
      externalCell: null,
      externalClosingPromise: null,
    };
    this.cells.set(key, cell);
    return cell;
  }

  private async ensureCellPrepared(cell: ProfileCell): Promise<void> {
    if (cell.prepared) return;
    if (cell.preparePromise !== null) {
      return await cell.preparePromise;
    }
    let preparing: Promise<void> | null = null;
    preparing = (async () => {
      // Yield one microtask so `cell.preparePromise` is assigned before any
      // synchronous lease refusal executes the `finally` cleanup block.
      await Promise.resolve();
      let acquiredLease: ProfileOperationLease | null = null;
      try {
        if (!cell.preAcquired && cell.lease === null) {
          try {
            acquiredLease = this.acquireProfileLease(cell.profileDir);
          } catch (error) {
            if (error instanceof ProfileBusyError) {
              throw new BrokerRefusal("profile_busy", error.message);
            }
            throw error;
          }
          cell.lease = acquiredLease;
        }
        await this.fenceStaleOwner(cell.profileDir);
        await writeProfileBrokerOwnerMetadata(cell.profileDir);
        cell.recordedChromePid = null;
        cell.runtime.claimProfile(cell.profileDir);
        cell.prepared = true;
      } catch (error) {
        if (acquiredLease !== null) {
          try {
            acquiredLease.release();
          } catch {
            // Best effort release on failed preparation.
          }
          if (cell.lease === acquiredLease) cell.lease = null;
        }
        throw error;
      } finally {
        if (cell.preparePromise === preparing) {
          cell.preparePromise = null;
        }
      }
    })();
    cell.preparePromise = preparing;
    try {
      await preparing;
    } finally {
      if (cell.preparePromise === preparing) {
        cell.preparePromise = null;
      }
    }
  }

  private resolveExternalTargetProfile(options: {
    profileDir?: string;
    profile?: string;
  }): { profileDir: string; profileName?: string } {
    if (options.profileDir !== undefined) {
      const profileName =
        options.profile !== undefined ? validateNamedProfileSlug(options.profile) : undefined;
      return {
        profileDir: profilePathIdentity(options.profileDir),
        ...(profileName !== undefined ? { profileName } : {}),
      };
    }
    return this.resolveTargetProfile({
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
    });
  }

  private hasLegacyCustody(cell: ProfileCell): boolean {
    return cell.legacyReservations > 0 || cell.runtime.hasActiveUsage();
  }

  private isLiveProcessExited(live: ExternalBrowserCellLiveHandle<unknown>): boolean {
    return live.isProcessExited !== undefined ? live.isProcessExited() : live.isClosed();
  }

  private isExternalCellActive(cell: ProfileCell): boolean {
    if (cell.externalClosingPromise !== null) return true;
    if (cell.externalCell === null) return false;
    if (cell.externalCell.closeUnproven) return true;
    if (
      cell.externalCell.live !== null &&
      cell.externalCell.live.isClosed() &&
      this.isLiveProcessExited(cell.externalCell.live)
    ) {
      return false;
    }
    return true;
  }

  private confirmExternalProcessExited(
    cell: ProfileCell,
    target: ExternalCellState,
  ): boolean {
    if (target.spawnedProcess !== null && !target.spawnedProcess.isProcessExited()) {
      return false;
    }
    if (target.spawnedChrome !== null) {
      const state = profileProcessIdentityState(target.spawnedChrome, cell.profileDir);
      if (state !== "stale") return false;
    }
    if (target.spawnAttempted) {
      const marked = findMarkedProfileProcesses(cell.profileDir, target.launchMarker);
      if (marked.length > 0) return false;
      const holder = readLockHolder(cell.profileDir);
      if (holder !== null && !holder.stale) return false;
    }
    return true;
  }

  private async waitForExternalProcessExit(
    cell: ProfileCell,
    target: ExternalCellState,
    timeoutMs: number,
  ): Promise<boolean> {
    if (this.confirmExternalProcessExited(cell, target)) return true;
    if (timeoutMs <= 0) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, Math.min(25, Math.max(1, deadline - Date.now())));
        timer.unref?.();
      });
      if (this.confirmExternalProcessExited(cell, target)) return true;
    }
    return this.confirmExternalProcessExited(cell, target);
  }

  private async teardownExternalCell(
    cell: ProfileCell,
    target: ExternalCellState,
  ): Promise<void> {
    if (cell.externalClosingPromise !== null) {
      await cell.externalClosingPromise;
      return;
    }
    if (cell.externalCell !== target) return;
    let closedCleanly = true;
    const closing = (async () => {
      let live = target.live;
      if (live === null) {
        live = await target.launchPromise.catch(() => null);
      }
      if (live !== null) {
        const chromeId = live.chromeIdentity?.() ?? null;
        if (chromeId !== null) {
          target.spawnedChrome =
            chromeId.process_marker === undefined
              ? { ...chromeId, process_marker: target.launchMarker }
              : chromeId;
        }
        try {
          await live.close();
        } catch {
          closedCleanly = false;
        }
        if (closedCleanly && !this.isLiveProcessExited(live)) {
          closedCleanly = false;
        }
      } else if (target.spawnedProcess !== null && !target.spawnedProcess.isProcessExited()) {
        try {
          await target.spawnedProcess.closeProcess();
        } catch {
          closedCleanly = false;
        }
        if (closedCleanly && !target.spawnedProcess.isProcessExited()) {
          closedCleanly = false;
        }
      }
      if (
        closedCleanly &&
        !(await this.waitForExternalProcessExit(cell, target, live !== null ? 1_500 : 0))
      ) {
        closedCleanly = false;
      }
      if (closedCleanly) {
        target.closeUnproven = false;
        if (!this.hasLegacyCustody(cell)) {
          if (cell.prepared && (cell.lease !== null || cell.preAcquired)) {
            await rm(join(cell.profileDir, PROFILE_BROKER_OWNER_FILE), { force: true }).catch(
              () => undefined,
            );
            cell.recordedChromePid = null;
          }
          if (cell.lease !== null) {
            try {
              cell.lease.release();
            } catch {
              // Best-effort lease release on external cell shutdown.
            }
            cell.lease = null;
            cell.prepared = cell.preAcquired;
          }
        }
      } else {
        target.closeUnproven = true;
      }
    })();
    cell.externalClosingPromise = closing;
    try {
      await closing;
    } finally {
      if (closedCleanly && cell.externalCell === target) {
        cell.externalCell = null;
      }
      if (cell.externalClosingPromise === closing) {
        cell.externalClosingPromise = null;
      }
    }
  }

  async acquireExternalCell<TDriver>(
    options: ExternalBrowserCellAcquireOptions<TDriver>,
  ): Promise<ExternalBrowserCellHandle<TDriver>> {
    if (this.closing) throw new BrokerRefusal("maintenance", "Broker custody is draining");
    const { profileDir, profileName } = this.resolveExternalTargetProfile({
      ...(options.profileDir !== undefined ? { profileDir: options.profileDir } : {}),
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
    });
    const cell = this.getOrCreateCell(profileDir, profileName);

    for (;;) {
      if (this.closing) throw new BrokerRefusal("maintenance", "Broker custody is draining");
      if (cell.externalClosingPromise !== null) {
        await cell.externalClosingPromise;
        continue;
      }
      if (
        cell.externalCell !== null &&
        !cell.externalCell.closeUnproven &&
        cell.externalCell.live !== null &&
        cell.externalCell.live.isClosed()
      ) {
        await this.teardownExternalCell(cell, cell.externalCell);
        continue;
      }
      break;
    }

    if (this.hasLegacyCustody(cell)) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "Profile already has an active legacy browser session; close it before opening a Squirewright session on the same profile",
      );
    }

    let activeCell: ExternalCellState;
    const existing = cell.externalCell;
    if (existing !== null) {
      if (existing.closeUnproven) {
        throw new BrokerRefusal(
          "cleanup_unknown",
          "Previous Squirewright browser closure is unproven; refusing to reopen profile",
        );
      }
      if (options.background !== undefined && existing.background !== options.background) {
        throw new BrokerRefusal(
          "incompatible_runtime",
          `Profile already has an active ${existing.background ? "background" : "headed"} Squirewright session; close it before opening a ${options.background ? "background" : "headed"} session`,
        );
      }
      if (
        options.proxyKey !== undefined &&
        options.proxyKey !== null &&
        options.proxyKey !== existing.proxyKey
      ) {
        throw new BrokerRefusal(
          "incompatible_runtime",
          "Profile already has an active Squirewright session with a different proxy configuration",
        );
      }
      existing.refCount += 1;
      activeCell = existing;
    } else {
      const launchBackground = options.background ?? true;
      const launchMarker = createOperatorBrowserMarker();
      const launchAbort = new AbortController();
      const createdCell: ExternalCellState = {
        launchMarker,
        launchAbort,
        launchPromise: null as unknown as Promise<ExternalBrowserCellLiveHandle<unknown>>,
        live: null,
        spawnAttempted: false,
        spawnedProcess: null,
        spawnedChrome: null,
        closeUnproven: false,
        refCount: 1,
        background: launchBackground,
        proxyKey: options.initialProxyKey ?? options.proxyKey ?? null,
        initialPageClaimed: false,
      };
      const launchPromise = (async (): Promise<ExternalBrowserCellLiveHandle<unknown>> => {
        // Yield one microtask so `createdCell.launchPromise` and `cell.externalCell`
        // are published synchronously before any refusal or async launch runs.
        await Promise.resolve();
        await this.ensureCellPrepared(cell);
        if (this.closing) {
          throw new BrokerRefusal("maintenance", "Broker custody is draining");
        }
        if (this.hasLegacyCustody(cell)) {
          throw new BrokerRefusal(
            "incompatible_runtime",
            "Profile already has an active legacy browser session; close it before opening a Squirewright session on the same profile",
          );
        }
        createdCell.spawnAttempted = true;
        await writeProfileBrokerOwnerMetadata(cell.profileDir, { launchMarker });
        cell.recordedChromePid = null;
        const launched = await options.launch({
          profileDir: cell.profileDir,
          background: launchBackground,
          launchMarker,
          signal: launchAbort.signal,
          withProfileLease: <T>(dir: string, fn: () => T): T =>
            this.withProfileOperationLease(dir, fn),
          onProcessSpawned: (handle) => {
            createdCell.spawnedProcess = handle;
          },
          onSpawned: async (chrome) => {
            const withMarker =
              chrome.process_marker === undefined
                ? { ...chrome, process_marker: launchMarker }
                : chrome;
            createdCell.spawnedChrome = withMarker;
            await this.recordSpawnedChromeMetadata(cell.profileDir, withMarker, launchMarker);
          },
        });
        createdCell.live = launched;
        createdCell.proxyKey = launched.proxyKey;
        const chromeId = launched.chromeIdentity?.() ?? null;
        if (chromeId !== null) {
          const withMarker =
            chromeId.process_marker === undefined
              ? { ...chromeId, process_marker: launchMarker }
              : chromeId;
          createdCell.spawnedChrome = withMarker;
          await this.recordSpawnedChromeMetadata(cell.profileDir, withMarker, launchMarker);
        }
        return launched;
      })();
      createdCell.launchPromise = launchPromise;
      cell.externalCell = createdCell;
      void launchPromise.then(
        (launched) => {
          createdCell.live = launched;
          createdCell.proxyKey = launched.proxyKey;
        },
        () => undefined,
      );
      activeCell = createdCell;
    }

    let live: ExternalBrowserCellLiveHandle<unknown>;
    try {
      live = await awaitPromiseWithAbort(activeCell.launchPromise, options.signal);
      activeCell.live = live;
      activeCell.proxyKey = live.proxyKey;
    } catch (error) {
      activeCell.refCount = Math.max(0, activeCell.refCount - 1);
      if (activeCell.refCount === 0) {
        activeCell.launchAbort.abort();
        await this.teardownExternalCell(cell, activeCell);
      }
      throw error;
    }

    const claimedInitialPage = !activeCell.initialPageClaimed;
    if (claimedInitialPage) {
      activeCell.initialPageClaimed = true;
    }

    let released = false;
    return {
      driver: live.driver as TDriver,
      profileDir: cell.profileDir,
      ...(profileName !== undefined ? { profile: profileName } : {}),
      claimedInitialPage,
      release: async (beforeSharedRelease?: () => Promise<void>) => {
        if (released) return;
        released = true;
        if (cell.externalCell !== activeCell) return;
        activeCell.refCount = Math.max(0, activeCell.refCount - 1);
        if (activeCell.refCount > 0) {
          if (beforeSharedRelease !== undefined) {
            await beforeSharedRelease();
          }
          return;
        }
        await this.teardownExternalCell(cell, activeCell);
      },
    };
  }

  async acquire(
    options: BrokerAcquireOptions,
    accountId?: string,
  ): Promise<{
    browser: BrowserController;
    profileDir: string;
    profile?: string;
    ephemeral?: boolean;
  }> {
    if (this.closing) throw new BrokerRefusal("maintenance", "Broker custody is draining");
    const { profileDir, profileName } = this.resolveTargetProfile(options);
    const cell = this.getOrCreateCell(profileDir, profileName);
    for (;;) {
      if (this.closing) throw new BrokerRefusal("maintenance", "Broker custody is draining");
      if (cell.externalClosingPromise !== null) {
        await cell.externalClosingPromise;
        continue;
      }
      if (
        cell.externalCell !== null &&
        !cell.externalCell.closeUnproven &&
        cell.externalCell.live !== null &&
        cell.externalCell.live.isClosed()
      ) {
        await this.teardownExternalCell(cell, cell.externalCell);
        continue;
      }
      break;
    }
    if (cell.externalCell?.closeUnproven === true) {
      throw new BrokerRefusal(
        "cleanup_unknown",
        "Previous Squirewright browser closure is unproven; refusing to reopen profile",
      );
    }
    if (this.isExternalCellActive(cell)) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "Profile already has an active Squirewright session running over a private --remote-debugging-pipe (zero TCP port); close it before opening a legacy browser session on the same profile",
      );
    }
    // Synchronously reserve the cell for Patchright BEFORE any async admission
    // step (`ensureCellPrepared`, `bindAccount`, `recycleIdentity`) so a
    // concurrent Squirewright open cannot race in and launch a second driver.
    cell.legacyReservations += 1;
    try {
      await this.ensureCellPrepared(cell);
      const acquired = await cell.runtime.acquire(
        {
          ...options,
          profileDir,
          ...(options.ephemeral === true &&
          options.ephemeralIdleTtlMs === undefined &&
          this.defaultEphemeralIdleTtlMs !== undefined
            ? { ephemeralIdleTtlMs: this.defaultEphemeralIdleTtlMs }
            : {}),
        },
        accountId,
      );
      await this.recordChromeOwnerMetadata(profileDir, acquired.browser);
      this.browserCells.set(acquired.browser, cell);
      return {
        ...acquired,
        ...(profileName !== undefined ? { profile: profileName } : {}),
      };
    } finally {
      cell.legacyReservations = Math.max(0, cell.legacyReservations - 1);
    }
  }

  liveProxyUrl(profileDir?: string): string | undefined {
    const key = profileDeviceIdentity(profilePathIdentity(profileDir ?? this.defaultProfileDir));
    return this.cells.get(key)?.runtime.liveProxyUrl();
  }

  async joinProfileForExternalCdp(
    options: { profileDir?: string; profile?: string; proxyUrl?: string },
    accountId?: string,
  ): Promise<{ cdpEndpoint: string; profileDir: string; release: () => void } | null> {
    if (this.closing) throw new BrokerRefusal("maintenance", "Broker custody is draining");
    const { profileDir } = this.resolveExternalTargetProfile(options);
    const key = profileDeviceIdentity(profileDir);
    const cell = this.cells.get(key);
    if (cell === undefined) return null;
    if (cell.preparePromise !== null && cell.externalCell === null) {
      await cell.preparePromise;
    }
    return await cell.runtime.joinForExternalCdp(profileDir, options, accountId);
  }

  hasActiveProfile(profileDir: string): boolean {
    const key = profileDeviceIdentity(profilePathIdentity(profileDir));
    const cell = this.cells.get(key);
    if (cell === undefined) return false;
    return (
      cell.preparePromise !== null ||
      this.hasLegacyCustody(cell) ||
      this.isExternalCellActive(cell)
    );
  }

  hasActiveLegacyProfile(profileDir: string): boolean {
    const key = profileDeviceIdentity(profilePathIdentity(profileDir));
    const cell = this.cells.get(key);
    if (cell === undefined) return false;
    return (
      this.hasLegacyCustody(cell) ||
      (cell.preparePromise !== null && cell.externalCell === null)
    );
  }

  hasActiveExternalProfile(profileDir: string): boolean {
    const key = profileDeviceIdentity(profilePathIdentity(profileDir));
    const cell = this.cells.get(key);
    if (cell === undefined) return false;
    return this.isExternalCellActive(cell);
  }

  withProfileOperationLease<T>(profileDir: string, fn: () => T): T {
    if (this.closing) {
      throw new ProfileBusyError("Broker profile custody is closing");
    }
    const resolved = profilePathIdentity(profileDir);
    const key = profileDeviceIdentity(resolved);
    const cell = this.cells.get(key);
    const alreadyOwned =
      this.preAcquiredKeys.has(key) ||
      (cell !== undefined && (cell.preAcquired || cell.lease !== null));
    if (alreadyOwned) {
      return fn();
    }
    const lease = this.acquireProfileLease(resolved);
    try {
      return fn();
    } finally {
      lease.release();
    }
  }

  pinSession(
    browser: BrowserController,
    kind: SessionReapPinKind,
    pinId?: string,
  ): () => void {
    const cell = this.browserCells.get(browser);
    if (cell === undefined) return () => undefined;
    return cell.runtime.pinSession(browser, kind, pinId);
  }

  touchSession(browser: BrowserController): void {
    this.browserCells.get(browser)?.runtime.touchSession(browser);
  }

  isSessionPinned(browser: BrowserController): boolean {
    return this.browserCells.get(browser)?.runtime.isSessionPinned(browser) ?? false;
  }

  async cleanupAdmission(sessionId: string): Promise<boolean> {
    const results = await Promise.all(
      [...this.cells.values()].map(async (cell) => await cell.runtime.cleanupAdmission(sessionId)),
    );
    return results.every(Boolean);
  }

  async orphanAdmission(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.cells.values()].map(async (cell) => await cell.runtime.orphanAdmission(sessionId)),
    );
  }

  async orphan(browser: BrowserController): Promise<void> {
    const cell = this.browserCells.get(browser);
    if (cell !== undefined) {
      await cell.runtime.orphan(browser);
      this.browserCells.delete(browser);
      return;
    }
    for (const candidate of this.cells.values()) {
      if (candidate.runtime.ownsBrowser(browser)) {
        await candidate.runtime.orphan(browser);
        return;
      }
    }
  }

  async release(browser: BrowserController, beforeRelease?: () => Promise<void>): Promise<void> {
    const cell =
      this.browserCells.get(browser) ??
      [...this.cells.values()].find((candidate) => candidate.runtime.ownsBrowser(browser));
    if (cell === undefined) {
      if (beforeRelease !== undefined) {
        throw new BrokerRefusal("cleanup_unknown", "No retained closure proof for this tab family");
      }
      return;
    }
    await cell.runtime.release(browser, beforeRelease);
    this.browserCells.delete(browser);
  }

  custodyStatus(): { draining: boolean; ownsLiveBrowser: boolean } {
    const defaultKey = profileDeviceIdentity(this.defaultProfileDir);
    const defaultCell = this.cells.get(defaultKey);
    const defaultStatus = defaultCell?.runtime.custodyStatus() ?? {
      draining: this.closing,
      ownsLiveBrowser: false,
    };
    const anyLive = [...this.cells.values()].some(
      (cell) =>
        cell.runtime.custodyStatus().ownsLiveBrowser || this.isExternalCellActive(cell),
    );
    return {
      draining: this.closing || defaultStatus.draining,
      ownsLiveBrowser: defaultStatus.ownsLiveBrowser || anyLive,
    };
  }

  activeSessionCount(): number {
    let total = 0;
    for (const cell of this.cells.values()) {
      total += cell.runtime.activeSessionCount() + (cell.externalCell?.refCount ?? 0);
    }
    return total;
  }

  activeProfiles(): string[] {
    return [...this.cells.values()].map((cell) => cell.profileDir);
  }

  async close(): Promise<boolean> {
    if (
      this.activeSessionCount() > 0 ||
      [...this.cells.values()].some((cell) => cell.legacyReservations > 0)
    ) {
      return false;
    }
    const priorClosing = this.closing;
    this.closing = true;
    let allClosed = true;
    for (const cell of this.cells.values()) {
      if (cell.externalClosingPromise !== null) {
        await cell.externalClosingPromise.catch(() => undefined);
      }
      if (cell.externalCell !== null) {
        await this.teardownExternalCell(cell, cell.externalCell);
        if (cell.externalCell !== null) {
          allClosed = false;
          continue;
        }
      }
      const closed = await cell.runtime.close();
      if (!closed) {
        allClosed = false;
        continue;
      }
      if (cell.lease !== null || cell.preAcquired) {
        await rm(join(cell.profileDir, PROFILE_BROKER_OWNER_FILE), { force: true }).catch(
          () => undefined,
        );
        cell.recordedChromePid = null;
      }
      if (cell.lease !== null) {
        try {
          cell.lease.release();
        } catch {
          // Best-effort lease release on shutdown.
        }
        cell.lease = null;
        cell.prepared = cell.preAcquired;
      }
    }
    if (!allClosed) {
      this.closing = priorClosing;
      return false;
    }
    return true;
  }
}
