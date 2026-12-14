import { isLegacyDefaultProfileDir } from "../profile-path.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { brokerAccountBindingPath } from "./account-binding.js";
import { createOperatorBrowserMarker } from "../browser-launch-marker.js";
import { linuxBrowserUsesScope, stopBrowserScope } from "../browser-scope.js";
import {
  readCookieFlushHoldRemainingMs,
} from "../cookie-journal.js";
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
  usesScope?: () => boolean;
  stopScope?: (profileDir: string, graceMs: number) => Promise<void>;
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
  const usesScope =
    deps.usesScope ??
    (() =>
      deps.identityState === undefined &&
      deps.processInspection === undefined &&
      linuxBrowserUsesScope());
  const stopScope = deps.stopScope ?? stopBrowserScope;
  const effectiveGracefulTimeoutMs = (): number =>
    Math.max(gracefulTimeoutMs, readCookieFlushHoldRemainingMs(profileDir));
  let scopeStopped = false;
  const stopScopeWithFlushHold = async (): Promise<void> => {
    if (scopeStopped || !usesScope()) return;
    scopeStopped = true;
    await stopScope(profileDir, effectiveGracefulTimeoutMs()).catch(() => undefined);
  };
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
        await stopScopeWithFlushHold();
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
          await stopScopeWithFlushHold();
          signalledOrphanChrome = sendChromeSignal("SIGINT") || signalledOrphanChrome;
          const effectiveGracefulMs = effectiveGracefulTimeoutMs();
          let exited = await waitForOrphanChromeExit(
            isOrphanExited,
            effectiveGracefulMs,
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

/**
 * Single authoritative account-binding validator for durable Chrome profiles.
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

export interface MultiProfileBrokerCustodyOptions {
  /** Default physical profile directory when `profile` is omitted (defaults to `CHROME_PROFILE_DIR`). */
  defaultProfileDir?: string;
  /** Optional root directory for named durable profiles (defaults to `~/.trusty-squire/profiles`). */
  profilesRootDir?: string;
  /** Physical profile paths whose exclusive OS SQLite lease is already held by the daemon process. */
  preAcquiredProfiles?: readonly string[];
  /** Optional default idle TTL in ms for ephemeral sessions. */
  defaultEphemeralIdleTtlMs?: number;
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
  deferIdleTeardownMs?: (profileDir: string) => number;
  deferredTeardownTimer: ReturnType<typeof setTimeout> | null;
}

interface ProfileCell {
  readonly key: string;
  readonly profileDir: string;
  readonly profileName?: string;
  readonly preAcquired: boolean;
  lease: ProfileOperationLease | null;
  prepared: boolean;
  preparePromise: Promise<void> | null;
  recordedChromePid: number | null;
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
 * Squirewright browser cells keyed by canonical `profileDeviceIdentity`.
 */
export class MultiProfileBrokerCustody implements BrokerBrowserCustody {
  private readonly defaultProfileDir: string;
  private readonly profilesRootDir?: string;
  private readonly preAcquiredKeys = new Set<string>();
  readonly defaultEphemeralIdleTtlMs?: number;
  private readonly acquireProfileLease: (profileDir: string) => ProfileOperationLease;
  private readonly fenceStaleOwner: (profileDir: string) => Promise<StaleProfileFenceResult>;
  private readonly cells = new Map<string, ProfileCell>();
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
    this.acquireProfileLease = options.acquireProfileLease ?? acquireProfileOperationGuard;
    this.fenceStaleOwner = options.fenceStaleOwner ?? ((dir) => fenceStaleProfileOwner(dir));
    this.getOrCreateCell(this.defaultProfileDir);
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

  claimProfile(profileDir = this.defaultProfileDir): void {
    const resolved = profilePathIdentity(profileDir);
    this.getOrCreateCell(resolved);
  }

  private getOrCreateCell(profileDir: string, profileName?: string): ProfileCell {
    if (isLegacyDefaultProfileDir(profileDir, this.profilesRootDir)) {
      throw new BrokerRefusal("invalid_profile", 'The name "default" is reserved for the main profile.');
    }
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
    const cell: ProfileCell = {
      key,
      profileDir,
      ...(profileName !== undefined ? { profileName } : {}),
      preAcquired,
      lease: null,
      prepared: preAcquired,
      preparePromise: null,
      recordedChromePid: null,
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
    if (options.profile !== undefined) {
      const dir = resolveNamedProfileDir(
        options.profile,
        this.profilesRootDir !== undefined ? { profilesRootDir: this.profilesRootDir } : undefined,
      );
      return { profileDir: profilePathIdentity(dir), profileName: options.profile };
    }
    return { profileDir: this.defaultProfileDir };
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
      if (options.requireDirectProxy === true && existing.proxyKey !== null) {
        throw new BrokerRefusal(
          "incompatible_runtime",
          "Profile already has an active Squirewright session with a different proxy configuration",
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
      if (existing.deferredTeardownTimer !== null) {
        clearTimeout(existing.deferredTeardownTimer);
        existing.deferredTeardownTimer = null;
      }
      if (options.deferIdleTeardownMs !== undefined) {
        existing.deferIdleTeardownMs = options.deferIdleTeardownMs;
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
        ...(options.deferIdleTeardownMs !== undefined
          ? { deferIdleTeardownMs: options.deferIdleTeardownMs }
          : {}),
        deferredTeardownTimer: null,
      };
      const launchPromise = (async (): Promise<ExternalBrowserCellLiveHandle<unknown>> => {
        await Promise.resolve();
        await this.ensureCellPrepared(cell);
        if (this.closing) {
          throw new BrokerRefusal("maintenance", "Broker custody is draining");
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
        const deferMs = activeCell.deferIdleTeardownMs?.(cell.profileDir) ?? 0;
        if (deferMs > 0 && !this.closing) {
          if (activeCell.deferredTeardownTimer !== null) {
            clearTimeout(activeCell.deferredTeardownTimer);
          }
          activeCell.deferredTeardownTimer = setTimeout(() => {
            activeCell.deferredTeardownTimer = null;
            if (cell.externalCell === activeCell && activeCell.refCount === 0) {
              void this.teardownExternalCell(cell, activeCell);
            }
          }, deferMs);
          activeCell.deferredTeardownTimer.unref?.();
          return;
        }
        await this.teardownExternalCell(cell, activeCell);
      },
    };
  }

  liveProxyUrl(profileDir?: string): string | undefined {
    const key = profileDeviceIdentity(profilePathIdentity(profileDir ?? this.defaultProfileDir));
    const proxyKey = this.cells.get(key)?.externalCell?.proxyKey;
    if (typeof proxyKey !== "string" || proxyKey.length === 0) return undefined;
    const server = proxyKey.split("|")[0];
    return server !== undefined && server.length > 0 ? server : undefined;
  }

  hasActiveProfile(profileDir: string): boolean {
    const key = profileDeviceIdentity(profilePathIdentity(profileDir));
    const cell = this.cells.get(key);
    if (cell === undefined) return false;
    return cell.preparePromise !== null || this.isExternalCellActive(cell);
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

  custodyStatus(): { draining: boolean; ownsLiveBrowser: boolean } {
    const anyLive = [...this.cells.values()].some((cell) => this.isExternalCellActive(cell));
    return {
      draining: this.closing,
      ownsLiveBrowser: anyLive,
    };
  }

  activeSessionCount(): number {
    let total = 0;
    for (const cell of this.cells.values()) {
      total += cell.externalCell?.refCount ?? 0;
    }
    return total;
  }

  activeProfiles(): string[] {
    return [...this.cells.values()].map((cell) => cell.profileDir);
  }

  async close(): Promise<boolean> {
    if (this.activeSessionCount() > 0) {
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
        if (cell.externalCell.deferredTeardownTimer !== null) {
          clearTimeout(cell.externalCell.deferredTeardownTimer);
          cell.externalCell.deferredTeardownTimer = null;
        }
        const holdRemainingMs = cell.externalCell.deferIdleTeardownMs?.(cell.profileDir) ?? 0;
        if (holdRemainingMs > 0) {
          await new Promise<void>((resolveWait) => {
            const t = setTimeout(resolveWait, holdRemainingMs);
            t.unref?.();
          });
        }
        await this.teardownExternalCell(cell, cell.externalCell);
        if (cell.externalCell !== null) {
          allClosed = false;
          continue;
        }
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
