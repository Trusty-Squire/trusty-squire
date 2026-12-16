// The connect sign-in ceremony, owned end to end by the broker daemon.
//
// `connect` used to host the ceremony itself: it opened the tab, ran the noVNC
// helpers as its own children, polled the install claim, and learned about
// Finish from a loopback callback or by observing the tab. Every one of those
// lived inside a foreground command that an agent's bounded tool call can end,
// freeze or re-run mid-sign-in, and Chrome's Local Network Access gate blocks
// the loopback callback outright. So the daemon — already the long-lived owner
// of Chrome and the display — runs it instead, and completes on server-side
// facts only: `/status` delivers the claim (the daemon writes the session) and
// reports the person's Finish (the daemon closes the window). `connect` asks
// for the ceremony, prints where it is, and returns.
//
// One ceremony at a time per broker. Only callers targeting the same
// profile can join a live sign-in.

import { resolveNamedProfileDir, validateNamedProfileSlug } from "../profile-path.js";
import { clearBrowserProfile, clearProviderCookies } from "../login-state.js";
import { ProfileBusyError, withProfileOperationGuard } from "../profile.js";
import { BrokerRefusal } from "./refusal.js";
import { rmdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { InteractiveElement, ShareRelayAuth } from "../driver/index.js";
import {
  GMAIL_FEED_URL,
  GOOGLE_ACCOUNT_PROBE_URL,
  googleSessionFromAccountPage,
  googleSessionFromFeed,
  isCeremonyTabAlreadyVisible,
  type CeremonyBrowserPlacement,
  type SharedCeremonyExposure,
} from "../google-login.js";
import type { OAuthProviderId } from "../oauth-providers.js";
import type { SessionData } from "../../session.js";
import { registerInstallShareUrl } from "../../api-client.js";
import {
  ceremonyFinalizePlanSchema,
  agentConfigPlanSchema,
  type AgentConfigPlan,
  type CeremonyFinalizePlan,
  type InstallClaim,
} from "../../install/ceremony-finalize.js";
import {
  bindSessionWriteSignal,
  runWithCeremonyWriteSignal,
} from "../../install/ceremony-write-signal.js";
import { recordProfileSignIn, type DiscoveredGoogleAccount } from "../provider-identity.js";
import type { OperatorBroker } from "./operator.js";

const oauthProvider = z.enum(["google", "github"]);

const ceremonyProfile = z.string().transform(validateNamedProfileSlug).optional();

const ceremonyTarget = {
  profile: ceremonyProfile,
  reservedProfile: z.literal(true).optional(),
  forceRelogin: z.enum(["all", "google", "github"]).optional(),
};

export const ceremonyStartSchema = z
  .object({
    action: z.literal("start"),
    ...ceremonyTarget,
    confirmUrl: z.string().url(),
    setupCode: z.string().min(1),
    // Short-lived install-scoped capability minted by /v1/mcp/install/initiate
    // and held only in broker memory for retrieving handoff_url after Finish.
    handoffCapability: z.string().min(1).optional(),
    apiBase: z.string().url(),
    // What is left of the pairing token's life, counted by connect from the
    // moment its initiate response arrived (never a wall-clock difference).
    ttlMs: z.number().int().positive(),
    // Whether the person running connect is at the machine's own screen. Only
    // connect can answer that; the daemon's environment cannot.
    callerHasDisplay: z.boolean(),
    // The person's own tunnel (TS_LOGIN_PUBLIC_HOSTNAME / TS_LOGIN_LOCAL_PORT),
    // read from connect's environment. Absent: the daemon's own, or a quick
    // tunnel.
    namedTunnel: z
      .object({ hostname: z.string().min(1), port: z.number().int().min(1).max(65_535) })
      .strict()
      .optional(),
    // Present only for `--force-relogin=github`: the window stays open until
    // the GitHub session reaches the profile, not only until Finish.
    requestedProvider: z.literal("github").optional(),
    // Link-only mode (`connect --skip-browser`): track the claim in the
    // background without opening Chrome or starting ShareGateway.
    skipBrowser: z.boolean().optional(),
    // Old provider sessions to sign out in the ceremony tab first, because
    // the standalone cookie clear found the profile busy.
    forceReloginProviders: z.array(oauthProvider).optional(),
    finalize: ceremonyFinalizePlanSchema,
  })
  .strict();
export type CeremonyStartRequest = z.infer<typeof ceremonyStartSchema>;

const ceremonyRequestSchema = z.union([
  ceremonyStartSchema,
  z.object({ action: z.literal("get"), confirmUrl: z.string().url().optional() }).strict(),
  z
    .object({
      action: z.literal("join"),
      ...ceremonyTarget,
      agentConfigs: z.array(agentConfigPlanSchema),
    })
    .strict(),
  z.object({ action: z.literal("probe_google"), profile: ceremonyProfile }).strict(),
]);
export type CeremonyRequest = z.infer<typeof ceremonyRequestSchema>;

// Hold the same lease across clearing cookies and resetting the profile.
// If Chrome already owns it, sign out through the admitted ceremony tab.
export async function prepareCeremonyRelogin(
  profileDir: string,
  force: NonNullable<CeremonyStartRequest["forceRelogin"]>,
): Promise<OAuthProviderId[]> {
  try {
    return await withProfileOperationGuard(profileDir, async () => {
      const cleared =
        force === "all"
          ? await clearProviderCookies(profileDir)
          : await clearProviderCookies(profileDir, force);
      if (!cleared) {
        throw new BrokerRefusal(
          "cookie_clear_failed",
          "I couldn't verify that the previous provider cookies were cleared. " +
            "Close every Chrome process using the bot profile and retry with --force-relogin.",
        );
      }
      if (force === "all") clearBrowserProfile(profileDir);
      return [];
    });
  } catch (err) {
    if (!(err instanceof ProfileBusyError)) throw err;
    return force === "all" ? ["google", "github"] : [force];
  }
}

export type CeremonyTerminalOutcome = "completed" | "expired" | "failed";

/** What a ceremony call answers for start/get/join. */
export type CeremonyView =
  | { state: "none"; brokerRelogin?: true }
  | {
      state: "live";
      confirm_url: string;
      browser_location:
        | Exclude<CeremonyBrowserPlacement, { kind: "unreachable" }>
        | { kind: "none" };
      // True when this call joined a ceremony that was already running.
      reused: boolean;
      // The broker will release the empty directory if this sign-in expires.
      reservedProfile?: true;
      deferredRelogin?: true;
    }
  // Authoritative terminal outcome for a specific ceremony (`get` with `confirmUrl`).
  | {
      state: "settled";
      confirm_url: string;
      outcome: CeremonyTerminalOutcome;
      reason: string;
    }
  // The tab opened but nothing here can show it to anyone.
  | { state: "unshowable"; confirm_url: string; reason: string };

/** What a `probe_google` ceremony call answers (feed body never leaves the broker). */
export type CeremonyGoogleProbeState = "signed_in" | "signed_out" | "unknown";

export interface CeremonyGoogleProbeResult {
  state: CeremonyGoogleProbeState;
}

/** The `/status` answers the ceremony acts on. */
export type InstallStatus =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "claimed";
      agent_session_token: string;
      account_id: string;
      google_email?: string;
      install_preferences?: InstallClaim["preferences"];
      finished: boolean;
    }
  | { status: "delivered"; finished: boolean };

export interface CeremonyObservedControl {
  ref: string;
  role: string | null;
  label: string;
}

export interface CeremonyFetchTextResult {
  status: number;
  finalUrl: string;
  bodyText: string;
}

export interface CeremonyProviderIdentitySnapshot {
  readonly google: readonly DiscoveredGoogleAccount[];
  readonly github: readonly string[];
  readonly activeGitHubUsername: string | null;
}

export interface CeremonyLiveShareHandle {
  readonly url: string;
  stop(): Promise<void>;
  sendHandoff(handoffUrl?: string): boolean;
}

/** The broker session tab the ceremony runs in (Squirewright / rpcV1). */
export interface CeremonyTab {
  navigate(url: string): Promise<void>;
  observe(): Promise<CeremonyObservedControl[]>;
  click(ref: string): Promise<void>;
  fetchText(url: string): Promise<CeremonyFetchTextResult | null>;
  postJson?(
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ status: number; bodyText: string } | null>;
  readIdentities?(): Promise<CeremonyProviderIdentitySnapshot | null>;
  startLiveShare?(options?: {
    handoffBaseUrl?: string;
    relayAuth?: ShareRelayAuth;
    onHandoffPageReached?: () => void;
    namedTunnel?: { hostname: string; port: number };
    ttlMs?: number;
    onExpired?: () => void;
    onTunnelRecovered?: (newUrl: string) => void;
  }): Promise<CeremonyLiveShareHandle>;
  close(): Promise<void>;
}

export const HANDOFF_CAPABILITY_HEADER = "x-handoff-capability";

export type FetchInstallHandoffResult =
  | { kind: "ok"; handoffUrl: string }
  | { kind: "unavailable" }
  | { kind: "retryable"; detail: string };

export interface FetchInstallHandoffContext {
  timeoutMs: number;
  signal: AbortSignal;
  confirmUrl: string;
  tab: CeremonyTab | null;
}

export interface CeremonyHostDeps {
  profileDir: string;
  openTab(
    url: string,
    options?: { profile?: string; background?: boolean; callerHasDisplay?: boolean },
  ): Promise<CeremonyTab>;
  logoutProviders(
    tab: CeremonyTab,
    confirmUrl: string,
    providers: readonly OAuthProviderId[],
  ): Promise<void>;
  expose(input: {
    profileDir: string;
    callerHasDisplay: boolean;
    namedTunnel?: { hostname: string; port: number };
    confirmUrl?: string;
    setupCode?: string;
    handoffCapability?: string;
    apiBase?: string;
    ttlMs?: number;
    tab?: CeremonyTab;
    onExpired: () => void;
    onHandoffPageReached?: () => void;
    onTunnelRecovered?: (newUrl: string) => void;
  }): Promise<SharedCeremonyExposure>;
  pollStatus(apiBase: string, setupCode: string): Promise<InstallStatus>;
  registerShareUrl?: (
    apiBase: string,
    setupCode: string,
    handoffCapability: string,
    upstreamUrl: string,
  ) => Promise<string | null>;
  fetchHandoff?: (
    apiBase: string,
    setupCode: string,
    handoffCapability: string,
    context?: FetchInstallHandoffContext,
  ) => Promise<FetchInstallHandoffResult>;
  finalize(
    plan: CeremonyFinalizePlan,
    claim: InstallClaim,
    profileDir: string,
  ): Promise<SessionData>;
  writeAgentConfigs(configs: readonly AgentConfigPlan[], session: SessionData): Promise<void>;
  detectProviders(profileDir: string): Promise<readonly OAuthProviderId[]>;
  log(line: string): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  handoffGraceMs?: number;
  handoffRetryIntervalMs?: number;
  handoffAttemptTimeoutMs?: number;
  shareRetryIntervalMs?: number;
  openExternalUrl?: (url: string) => Promise<void>;
}

interface LiveCeremony {
  profileDir: string;
  request: CeremonyStartRequest;
  finalize: CeremonyFinalizePlan;
  view: Extract<CeremonyView, { state: "live" }>;
  tab: CeremonyTab | null;
  beforeIdentities: CeremonyProviderIdentitySnapshot | null;
  stopExposure: (() => Promise<void>) | null;
  sendHandoff: ((handoffUrl?: string) => boolean) | null;
  deadline: number;
  claim: InstallClaim | null;
  session: SessionData | null;
  writtenAgentConfigs: AgentConfigPlan[];
  inFlightAgentConfigs: AgentConfigPlan[];
  pendingJoinWrites: Set<Promise<void>>;
  lastWriteError: string | null;
  ended: Promise<void> | null;
  settled: Promise<void>;
  markSettled: () => void;
  writeAbortController: AbortController;
}

const POLL_INTERVAL_MS = 3_000;
const HANDOFF_GRACE_MS = 2_500;
const HANDOFF_RETRY_INTERVAL_MS = 500;
const HANDOFF_ATTEMPT_TIMEOUT_MS = 5_000;
const SHARE_RETRY_INTERVAL_MS = 1_000;
const SHARE_RETRY_MAX_INTERVAL_MS = 5_000;
const MAX_RETAINED_OUTCOMES = 32;

function sameConfig(a: AgentConfigPlan, b: AgentConfigPlan): boolean {
  return (
    a.target === b.target &&
    a.configPath === b.configPath &&
    a.skillPath === b.skillPath &&
    a.agentIdentity === b.agentIdentity &&
    a.profileDir === b.profileDir &&
    a.profileName === b.profileName
  );
}

export class BrokerCeremonyHost {
  private live: LiveCeremony | null = null;
  private starting: Promise<CeremonyView> | null = null;
  private readonly recentOutcomes = new Map<
    string,
    Extract<CeremonyView, { state: "settled" }>
  >();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly handoffGraceMs: number;
  private readonly handoffRetryIntervalMs: number;
  private readonly handoffAttemptTimeoutMs: number;
  private readonly shareRetryIntervalMs: number;
  private readonly openExternalUrl: (url: string) => Promise<void>;
  private readonly fetchHandoff: (
    apiBase: string,
    setupCode: string,
    handoffCapability: string,
    context?: FetchInstallHandoffContext,
  ) => Promise<FetchInstallHandoffResult>;
  private readonly registerShareUrl: (
    apiBase: string,
    setupCode: string,
    handoffCapability: string,
    upstreamUrl: string,
  ) => Promise<string | null>;

  constructor(private readonly deps: CeremonyHostDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.handoffGraceMs = deps.handoffGraceMs ?? HANDOFF_GRACE_MS;
    this.handoffRetryIntervalMs =
      deps.handoffRetryIntervalMs ?? Math.min(this.pollIntervalMs, HANDOFF_RETRY_INTERVAL_MS);
    this.handoffAttemptTimeoutMs = deps.handoffAttemptTimeoutMs ?? HANDOFF_ATTEMPT_TIMEOUT_MS;
    this.shareRetryIntervalMs = deps.shareRetryIntervalMs ?? SHARE_RETRY_INTERVAL_MS;
    this.fetchHandoff =
      deps.fetchHandoff ??
      (async (_apiBase, setupCode, capability, context) =>
        await fetchInstallHandoffThroughTab(
          context?.tab ?? null,
          context?.confirmUrl ?? "",
          setupCode,
          capability,
          context?.timeoutMs ?? this.handoffAttemptTimeoutMs,
        ));
    this.registerShareUrl = deps.registerShareUrl ?? registerInstallShareUrl;
    this.openExternalUrl =
      deps.openExternalUrl ??
      (async (url: string) => {
        try {
          const openMod = await import("open");
          await openMod.default(url);
        } catch {
          // Best-effort OS default browser handoff.
        }
      });
  }

  /** The broker wire's `ceremony` method. */
  async call(params: Record<string, unknown>): Promise<CeremonyView | CeremonyGoogleProbeResult> {
    const request = ceremonyRequestSchema.parse(params);
    if (request.action === "get") return this.current(request.confirmUrl);
    if (request.action === "probe_google") return await this.probeGoogle(request.profile);
    if (request.action === "join") {
      await this.starting?.catch(() => undefined);
      while (this.live?.ended) await this.live.ended;
      if (this.live && request.forceRelogin && this.live.request.profile !== request.profile) {
        throw new BrokerRefusal("ceremony_active", "Finish sign-in on the other profile first.");
      }
      return this.live === null || this.live.request.profile !== request.profile
        ? { state: "none", brokerRelogin: true }
        : await this.join(this.live, request, request.agentConfigs);
    }
    return await this.start(request);
  }

  /** Probe Google's server-side session through the broker's shared Chrome cookie jar.
   * Account and inbox content stay inside the broker. */
  async probeGoogle(profile?: string): Promise<CeremonyGoogleProbeResult> {
    let tab: CeremonyTab | null = null;
    try {
      tab = await this.deps.openTab("about:blank", profile ? { profile } : undefined);
      const feed = await tab.fetchText(GMAIL_FEED_URL);
      if (feed !== null && googleSessionFromFeed(feed.status, feed.bodyText) === true) {
        return { state: "signed_in" };
      }
      const account = await tab.fetchText(GOOGLE_ACCOUNT_PROBE_URL);
      if (account === null) return { state: "unknown" };
      const live = googleSessionFromAccountPage(account.status, account.finalUrl, account.bodyText);
      if (live === true) return { state: "signed_in" };
      if (live === false) return { state: "signed_out" };
      return { state: "unknown" };
    } catch {
      return { state: "unknown" };
    } finally {
      await tab?.close().catch(() => undefined);
    }
  }

  current(confirmUrl?: string): CeremonyView {
    if (confirmUrl === undefined) {
      return this.live === null || this.live.ended !== null ? { state: "none" } : this.live.view;
    }
    const settled = this.recentOutcomes.get(confirmUrl);
    if (settled !== undefined) return settled;
    // Keep this ceremony visible as live while teardown/cleanup is still
    // running so the CLI waiter never observes a transient `none` gap before
    // the terminal outcome is recorded.
    if (this.live !== null && this.live.view.confirm_url === confirmUrl) {
      return this.live.view;
    }
    return { state: "none" };
  }

  private recordSettledOutcome(
    confirmUrl: string,
    outcome: CeremonyTerminalOutcome,
    reason: string,
  ): void {
    this.recentOutcomes.delete(confirmUrl);
    this.recentOutcomes.set(confirmUrl, {
      state: "settled",
      confirm_url: confirmUrl,
      outcome,
      reason,
    });
    while (this.recentOutcomes.size > MAX_RETAINED_OUTCOMES) {
      const oldest = this.recentOutcomes.keys().next().value;
      if (oldest === undefined) break;
      this.recentOutcomes.delete(oldest);
    }
  }

  /** Start the ceremony, or join the one already running. */
  async start(request: CeremonyStartRequest): Promise<CeremonyView> {
    while (this.live?.ended) await this.live.ended;
    if (this.live !== null) {
      if (this.live.request.profile !== request.profile) {
        throw new BrokerRefusal("ceremony_active", "Finish sign-in on the other profile first.");
      }
      return await this.join(
        this.live,
        request,
        request.finalize.agentConfigs,
        request.finalize.twoCaptchaKey,
      );
    }
    if (this.starting !== null) {
      const view = await this.starting.catch(() => null);
      if (view !== null && view.state === "unshowable") return view;
      return await this.start(request);
    }
    const starting = this.open(request);
    this.starting = starting;
    try {
      return await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  /** Daemon stop: close the window and the tab with it. */
  async shutdown(): Promise<void> {
    await this.starting?.catch(() => undefined);
    if (this.live !== null) await this.end(this.live, "broker shutting down");
  }

  // A later connect may be for another host agent; its config is written with
  // the same claim. Its other choices do not override the running ceremony.
  private async join(
    live: LiveCeremony,
    request: Extract<CeremonyRequest, { action: "join" | "start" }>,
    configs: readonly AgentConfigPlan[],
    twoCaptchaKey?: string,
  ): Promise<CeremonyView> {
    if (
      request.forceRelogin ||
      (request.action === "start" && request.forceReloginProviders?.length)
    ) {
      throw new BrokerRefusal(
        "ceremony_active",
        "Finish the open sign-in before forcing a new one.",
      );
    }
    if (request.reservedProfile && request.profile) {
      live.request.reservedProfile = true;
      live.view.reservedProfile = true;
    }
    const added = configs.filter(
      (config) => !live.finalize.agentConfigs.some((known) => sameConfig(known, config)),
    );
    live.finalize = {
      ...live.finalize,
      agentConfigs: [...live.finalize.agentConfigs, ...added],
      ...(live.finalize.twoCaptchaKey === undefined && twoCaptchaKey !== undefined
        ? { twoCaptchaKey }
        : {}),
    };
    if (live.session !== null && added.length > 0) {
      let writeFailed = false;
      let writeError: unknown = null;
      const addedSet = new Set(added);
      live.inFlightAgentConfigs = [...live.inFlightAgentConfigs, ...added];
      let writeTask!: Promise<void>;
      writeTask = runWithCeremonyWriteSignal(live.writeAbortController.signal, async () => {
        try {
          await this.deps.writeAgentConfigs(added, live.session!);
          if (live.writeAbortController.signal.aborted) return;
          live.writtenAgentConfigs = [...live.writtenAgentConfigs, ...added];
          if (this.allConfigsWritten(live)) live.lastWriteError = null;
        } catch (error) {
          if (live.writeAbortController.signal.aborted) return;
          writeFailed = true;
          writeError = error;
          live.lastWriteError = error instanceof Error ? error.message : String(error);
        } finally {
          live.inFlightAgentConfigs = live.inFlightAgentConfigs.filter(
            (config) => !addedSet.has(config),
          );
          live.pendingJoinWrites.delete(writeTask);
        }
      });
      live.pendingJoinWrites.add(writeTask);
      const settledInTime = await this.awaitWithinDeadline(writeTask, live.deadline, live.settled);
      if (settledInTime && writeFailed) {
        throw writeError;
      }
    }
    this.deps.log("[ceremony] a later connect joined the live sign-in");
    return { ...live.view, reused: true };
  }

  private async open(request: CeremonyStartRequest): Promise<CeremonyView> {
    const profileDir = request.profile
      ? resolveNamedProfileDir(request.profile)
      : this.deps.profileDir;
    const deadline = this.now() + request.ttlMs;
    const logout = request.forceRelogin
      ? await prepareCeremonyRelogin(profileDir, request.forceRelogin)
      : request.forceReloginProviders;
    if (logout?.length && request.skipBrowser) {
      throw new BrokerRefusal("profile_busy", "Close Chrome or retry without --skip-browser.");
    }
    this.recentOutcomes.delete(request.confirmUrl);
    if (request.skipBrowser === true) {
      let markSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });
      const live: LiveCeremony = {
        request,
        profileDir,
        finalize: request.finalize,
        view: {
          state: "live",
          confirm_url: request.confirmUrl,
          browser_location: { kind: "none" },
          reused: false,
          ...(request.reservedProfile && request.profile ? { reservedProfile: true as const } : {}),
        },
        tab: null,
        beforeIdentities: null,
        stopExposure: null,
        sendHandoff: null,
        deadline,
        claim: null,
        session: null,
        writtenAgentConfigs: [],
        inFlightAgentConfigs: [],
        pendingJoinWrites: new Set(),
        lastWriteError: null,
        ended: null,
        settled,
        markSettled,
        writeAbortController: new AbortController(),
      };
      this.live = live;
      this.deps.log("[ceremony] link-only sign-in open (no browser); waiting for the claim");
      void this.run(this.live);
      return this.live.view;
    }
    // Apply the caller's display decision BEFORE opening or raising any tab/window:
    // an SSH or headless caller (`callerHasDisplay: false`) talking to an
    // already-running desktop broker must never pop a foreground window on the desktop.
    const tab = await this.deps.openTab(request.confirmUrl, {
      ...(request.profile ? { profile: request.profile } : {}),
      background: !request.callerHasDisplay,
      callerHasDisplay: request.callerHasDisplay,
    });
    let exposure: SharedCeremonyExposure;
    let openAborted = false;
    const handoffPageReached = new AbortController();
    try {
      if (logout?.length) {
        await this.deps.logoutProviders(tab, request.confirmUrl, logout);
      }
      const beforeIdentities = (await tab.readIdentities?.().catch(() => null)) ?? null;
      let live: LiveCeremony | null = null;
      let shortUrlActive = false;
      let latestUpstreamUrl: string | null = null;
      let lastSyncedUpstreamUrl: string | null = null;
      let syncInFlight: Promise<void> | null = null;

      const scheduleRecoverySync = (): void => {
        if (syncInFlight !== null) return;
        syncInFlight = (async () => {
          let retryDelayMs = this.shareRetryIntervalMs;
          let loggedFailure = false;
          while (
            !openAborted &&
            live !== null &&
            this.live === live &&
            live.ended === null &&
            this.now() < live.deadline &&
            latestUpstreamUrl !== null &&
            latestUpstreamUrl !== lastSyncedUpstreamUrl
          ) {
            const activeLive = live;
            const targetUrl = latestUpstreamUrl;
            const capability = request.handoffCapability;
            if (capability === undefined) {
              activeLive.view = {
                ...activeLive.view,
                browser_location: { kind: "virtual", url: targetUrl },
              };
              lastSyncedUpstreamUrl = targetUrl;
              continue;
            }
            const shortUrl = await this.registerShareUrl(
              request.apiBase,
              request.setupCode,
              capability,
              targetUrl,
            ).catch(() => null);
            if (openAborted || this.live !== activeLive || activeLive.ended !== null) return;
            if (shortUrl !== null) {
              shortUrlActive = true;
              lastSyncedUpstreamUrl = targetUrl;
              retryDelayMs = this.shareRetryIntervalMs;
              loggedFailure = false;
              activeLive.view = {
                ...activeLive.view,
                browser_location: { kind: "virtual", url: shortUrl },
              };
              continue;
            }
            if (!shortUrlActive) {
              // No short link was ever handed out; update the raw URL directly.
              activeLive.view = {
                ...activeLive.view,
                browser_location: { kind: "virtual", url: targetUrl },
              };
              lastSyncedUpstreamUrl = targetUrl;
              continue;
            }
            if (!loggedFailure) {
              this.deps.log(
                "[ceremony] short share URL refresh failed after tunnel recovery (will retry)",
              );
              loggedFailure = true;
            }
            const remaining = activeLive.deadline - this.now();
            if (remaining <= 0) return;
            await this.sleep(Math.min(retryDelayMs, remaining));
            retryDelayMs = Math.min(retryDelayMs * 2, SHARE_RETRY_MAX_INTERVAL_MS);
          }
        })().finally(() => {
          syncInFlight = null;
          if (
            !openAborted &&
            live !== null &&
            this.live === live &&
            live.ended === null &&
            this.now() < live.deadline &&
            latestUpstreamUrl !== null &&
            latestUpstreamUrl !== lastSyncedUpstreamUrl
          ) {
            scheduleRecoverySync();
          }
        });
      };

      exposure = await this.deps.expose({
        profileDir,
        callerHasDisplay: request.callerHasDisplay,
        ...(request.namedTunnel !== undefined ? { namedTunnel: request.namedTunnel } : {}),
        confirmUrl: request.confirmUrl,
        setupCode: request.setupCode,
        ...(request.handoffCapability !== undefined
          ? { handoffCapability: request.handoffCapability }
          : {}),
        apiBase: request.apiBase,
        ttlMs: request.ttlMs,
        tab,
        onHandoffPageReached: () => handoffPageReached.abort(),
        // The share's own lifetime is a backstop past the pairing window; if it
        // ever fires, the ceremony it belongs to is over.
        onExpired: () => {
          if (live !== null) void this.end(live, "the sign-in window outlived its own bound");
        },
        onTunnelRecovered: (newUrl: string) => {
          // Always capture the latest recovered URL — even while startup
          // registration is still in flight (`live === null`).
          latestUpstreamUrl = newUrl;
          if (!openAborted && live !== null && live.ended === null) {
            scheduleRecoverySync();
          }
        },
      });
      if (exposure.kind === "unshowable") {
        openAborted = true;
        await tab.close().catch(() => undefined);
        this.deps.log(`[ceremony] the sign-in tab cannot be shown here: ${exposure.reason}`);
        return { state: "unshowable", confirm_url: request.confirmUrl, reason: exposure.reason };
      }
      let publicShareUrl: string | undefined;
      if (exposure.kind === "exposed") {
        if (latestUpstreamUrl === null) {
          latestUpstreamUrl = exposure.url;
        }
        publicShareUrl = latestUpstreamUrl;
        if (request.handoffCapability !== undefined) {
          while (!openAborted && this.now() < deadline && latestUpstreamUrl !== null) {
            const targetUrl: string = latestUpstreamUrl;
            const shortUrl = await this.registerShareUrl(
              request.apiBase,
              request.setupCode,
              request.handoffCapability,
              targetUrl,
            ).catch(() => null);
            if (shortUrl !== null) {
              publicShareUrl = shortUrl;
              shortUrlActive = true;
              lastSyncedUpstreamUrl = targetUrl;
              // If tunnel recovery arrived during the initial registration,
              // immediately sync the newer URL before handing back the view.
              if (latestUpstreamUrl !== targetUrl) {
                continue;
              }
              break;
            }
            // Initial registration failed before any short URL was minted:
            // fall back cleanly to the latest raw tunnel URL. If a short URL
            // WAS already minted on an earlier pass (e.g. initial pass succeeded
            // then startup-recovery refresh failed transiently), keep the short
            // URL and let the background retry loop sync `latestUpstreamUrl`.
            if (!shortUrlActive) {
              publicShareUrl = latestUpstreamUrl;
            }
            break;
          }
        }
      }
      let markSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });
      live = {
        request,
        profileDir,
        finalize: request.finalize,
        view: {
          state: "live",
          confirm_url: request.confirmUrl,
          browser_location:
            exposure.kind === "exposed"
              ? { kind: "virtual", url: publicShareUrl! }
              : { kind: "host_screen" },
          ...(logout?.length ? { deferredRelogin: true as const } : {}),
          reused: false,
          ...(request.reservedProfile && request.profile ? { reservedProfile: true as const } : {}),
        },
        tab,
        beforeIdentities,
        stopExposure: exposure.kind === "exposed" ? exposure.stop : null,
        sendHandoff: exposure.kind === "exposed" ? (exposure.sendHandoff ?? null) : null,
        deadline,
        claim: null,
        session: null,
        writtenAgentConfigs: [],
        inFlightAgentConfigs: [],
        pendingJoinWrites: new Set(),
        lastWriteError: null,
        ended: null,
        settled,
        markSettled,
        writeAbortController: new AbortController(),
      };
      this.live = live;
      if (
        exposure.kind === "exposed" &&
        latestUpstreamUrl !== null &&
        latestUpstreamUrl !== lastSyncedUpstreamUrl &&
        shortUrlActive
      ) {
        scheduleRecoverySync();
      }
    } catch (error) {
      openAborted = true;
      await tab.close().catch(() => undefined);
      throw error;
    }
    this.deps.log(
      `[ceremony] sign-in open (${this.live.view.browser_location.kind}); waiting for the claim and Finish`,
    );
    void this.run(
      this.live,
      this.live.view.browser_location.kind === "virtual" ? handoffPageReached.signal : undefined,
    );
    return this.live.view;
  }

  private async run(live: LiveCeremony, handoffPageReached?: AbortSignal): Promise<void> {
    const expiry = setTimeout(
      () => {
        void this.end(live, "the pairing window closed");
      },
      Math.max(0, live.deadline - this.now()),
    );
    try {
      let lastError = "";
      while (this.live === live && live.ended === null && this.now() < live.deadline) {
        let status: InstallStatus | null = null;
        try {
          status = await this.deps.pollStatus(live.request.apiBase, live.request.setupCode);
          lastError = "";
        } catch (error) {
          // A dropped request is not the end of a sign-in the person is still
          // doing. Say so once, keep polling until the pairing deadline.
          const message = error instanceof Error ? error.message : String(error);
          if (message !== lastError)
            this.deps.log(`[ceremony] install status poll failed: ${message}`);
          lastError = message;
        }
        if (this.live !== live || live.ended !== null) return;
        if (status?.status === "expired") {
          await this.end(live, "the install link expired");
          return;
        }
        if (status?.status === "claimed") {
          live.claim = {
            token: status.agent_session_token,
            account_id: status.account_id,
            ...(status.google_email !== undefined ? { google_email: status.google_email } : {}),
            ...(status.install_preferences !== undefined
              ? { preferences: status.install_preferences }
              : {}),
          };
          this.deps.log("[ceremony] account claimed");
        }
        await this.landClaim(live);
        if (live.ended !== null) return;
        const finished =
          status !== null &&
          (status.status === "claimed" || status.status === "delivered") &&
          status.finished;
        if (
          finished &&
          live.session !== null &&
          this.allConfigsWritten(live) &&
          live.lastWriteError === null &&
          (await this.requestedProviderPresent(live))
        ) {
          const handoff =
            live.request.skipBrowser !== true && live.request.handoffCapability !== undefined
              ? await this.resolveHandoffWithinWindow(live)
              : { expired: false };
          if (this.live !== live || live.ended !== null) return;
          await this.end(
            live,
            handoff.expired ? "the pairing window closed" : "finished",
            handoff.handoffUrl,
          );
          return;
        }
        if (handoffPageReached) {
          await this.waitForFinishPoll(handoffPageReached);
          if (handoffPageReached.aborted) handoffPageReached = undefined;
        } else {
          await this.sleep(this.pollIntervalMs);
        }
      }
      if (this.live === live) await this.end(live, "the pairing window closed");
    } finally {
      clearTimeout(expiry);
    }
  }

  private async waitForFinishPoll(handoffPageReached: AbortSignal): Promise<void> {
    if (handoffPageReached.aborted) return;
    let wake!: () => void;
    const reached = new Promise<void>((resolve) => {
      wake = resolve;
    });
    handoffPageReached.addEventListener("abort", wake, { once: true });
    try {
      await Promise.race([this.sleep(this.pollIntervalMs), reached]);
    } finally {
      handoffPageReached.removeEventListener("abort", wake);
    }
  }

  private allConfigsWritten(live: LiveCeremony): boolean {
    return live.finalize.agentConfigs.every((config) =>
      live.writtenAgentConfigs.some((known) => sameConfig(known, config)),
    );
  }

  // The token is delivered exactly once, so a failed write is retried on every
  // poll rather than abandoned.
  private async landClaim(live: LiveCeremony): Promise<void> {
    if (live.claim === null) return;
    if (live.session !== null && this.allConfigsWritten(live) && live.lastWriteError === null) {
      return;
    }
    try {
      if (live.session === null) {
        const plan = live.finalize;
        const session = await runWithCeremonyWriteSignal(live.writeAbortController.signal, () =>
          this.deps.finalize(plan, live.claim!, live.profileDir),
        );
        if (live.writeAbortController.signal.aborted) return;
        const trackedSession: SessionData = { ...session };
        bindSessionWriteSignal(trackedSession, live.writeAbortController.signal);
        live.session = trackedSession;
        live.writtenAgentConfigs = [...plan.agentConfigs];
        this.deps.log("[ceremony] session written");
      }
      while (true) {
        if (live.writeAbortController.signal.aborted) return;
        const pending = live.finalize.agentConfigs.filter(
          (config) =>
            !live.writtenAgentConfigs.some((known) => sameConfig(known, config)) &&
            !live.inFlightAgentConfigs.some((inFlight) => sameConfig(inFlight, config)),
        );
        if (pending.length === 0) break;
        const pendingSet = new Set(pending);
        live.inFlightAgentConfigs = [...live.inFlightAgentConfigs, ...pending];
        try {
          await runWithCeremonyWriteSignal(live.writeAbortController.signal, () =>
            this.deps.writeAgentConfigs(pending, live.session!),
          );
          if (live.writeAbortController.signal.aborted) return;
          live.writtenAgentConfigs = [...live.writtenAgentConfigs, ...pending];
        } finally {
          live.inFlightAgentConfigs = live.inFlightAgentConfigs.filter(
            (config) => !pendingSet.has(config),
          );
        }
      }
      if (this.allConfigsWritten(live)) live.lastWriteError = null;
    } catch (error) {
      if (live.writeAbortController.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      live.lastWriteError = message;
      this.deps.log(`[ceremony] writing the claimed session failed (will retry): ${message}`);
    }
  }

  private async resolveHandoffWithinWindow(
    live: LiveCeremony,
  ): Promise<{ expired: boolean; handoffUrl?: string }> {
    const capability = live.request.handoffCapability;
    if (capability === undefined) return { expired: false };
    let lastError = "";
    while (this.live === live && live.ended === null && this.now() < live.deadline) {
      const remainingBeforeAttempt = live.deadline - this.now();
      if (remainingBeforeAttempt <= 0) break;
      const attemptTimeoutMs = Math.max(
        1,
        Math.min(this.handoffAttemptTimeoutMs, remainingBeforeAttempt),
      );
      const controller = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const attemptTimeoutPromise = new Promise<FetchInstallHandoffResult>((resolve) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          resolve({
            kind: "retryable",
            detail: `handoff request timed out after ${attemptTimeoutMs}ms`,
          });
        }, attemptTimeoutMs);
      });
      let result: FetchInstallHandoffResult;
      try {
        result = await Promise.race([
          this.fetchHandoff(live.request.apiBase, live.request.setupCode, capability, {
            timeoutMs: attemptTimeoutMs,
            signal: controller.signal,
            confirmUrl: live.request.confirmUrl,
            tab: live.tab,
          }),
          attemptTimeoutPromise,
        ]);
      } catch (error) {
        result = {
          kind: "retryable",
          detail: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        controller.abort();
      }
      if (this.live !== live || live.ended !== null) return { expired: false };
      if (result.kind === "ok") {
        return { expired: false, handoffUrl: result.handoffUrl };
      }
      if (result.kind === "unavailable") {
        return { expired: false };
      }
      if (result.detail !== lastError) {
        this.deps.log(`[ceremony] handoff fetch failed (will retry): ${result.detail}`);
        lastError = result.detail;
      }
      const remaining = live.deadline - this.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(this.handoffRetryIntervalMs, remaining));
    }
    return { expired: this.now() >= live.deadline };
  }

  private async requestedProviderPresent(live: LiveCeremony): Promise<boolean> {
    if (live.request.requestedProvider !== "github") return true;
    const providers = await this.deps
      .detectProviders(live.profileDir)
      .catch((): readonly OAuthProviderId[] => []);
    return providers.includes("github");
  }

  private async readAuthenticatedGoogleEmail(live: LiveCeremony): Promise<string | null> {
    const claimedGoogleEmail = live.claim?.google_email?.trim();
    if (claimedGoogleEmail !== undefined && claimedGoogleEmail.length > 0) {
      return claimedGoogleEmail;
    }
    if (live.tab === null) return null;
    const apiBase = live.request.apiBase.replace(/\/+$/, "");
    const whoami = await live.tab.fetchText(`${apiBase}/v1/auth/whoami`).catch(() => null);
    if (whoami === null || whoami.status !== 200) return null;
    try {
      const parsed = JSON.parse(whoami.bodyText) as Record<string, unknown>;
      if (parsed.signed_in === true && typeof parsed.google_email === "string") {
        const googleEmail = parsed.google_email.trim();
        if (googleEmail.length > 0) return googleEmail;
      }
    } catch {
      return null;
    }
    return null;
  }

  private async recordCeremonyIdentityRecency(live: LiveCeremony): Promise<void> {
    if (live.session === null) return;
    const after =
      live.tab !== null && typeof live.tab.readIdentities === "function"
        ? await live.tab.readIdentities().catch(() => null)
        : null;
    const beforeGoogle = new Set(
      (live.beforeIdentities?.google ?? []).map((a) => a.email.toLowerCase()),
    );
    const addedGoogle = (after?.google ?? [])
      .filter((a) => !beforeGoogle.has(a.email.toLowerCase()))
      .map((a) => a.email);
    const authenticatedGoogleEmail = await this.readAuthenticatedGoogleEmail(live);
    const signedInGoogleEmails: string[] = [...addedGoogle];
    const addGoogleEmail = (email: string | null | undefined) => {
      const trimmed = email?.trim();
      if (!trimmed) return;
      if (!signedInGoogleEmails.some((e) => e.toLowerCase() === trimmed.toLowerCase())) {
        signedInGoogleEmails.push(trimmed);
      }
    };
    if (authenticatedGoogleEmail !== null) {
      // Carry the authenticated Google OAuth identity through completion so
      // re-signing into an existing lower Google slot updates its recency
      // timestamp even when the Trusty Squire account email differs.
      const matchingLive = (after?.google ?? []).find(
        (a) => a.email.toLowerCase() === authenticatedGoogleEmail.toLowerCase(),
      );
      addGoogleEmail(matchingLive?.email ?? authenticatedGoogleEmail);
    } else if (signedInGoogleEmails.length === 0 && (after?.google.length ?? 0) === 1) {
      addGoogleEmail(after!.google[0]!.email);
    }

    const beforeGitHub = new Set((live.beforeIdentities?.github ?? []).map((u) => u.toLowerCase()));
    const addedGitHub = (after?.github ?? []).filter((u) => !beforeGitHub.has(u.toLowerCase()));
    const signedInGitHubUsernames: string[] = [...addedGitHub];
    if (
      after !== null &&
      after.activeGitHubUsername !== null &&
      !signedInGitHubUsernames.some(
        (u) => u.toLowerCase() === after.activeGitHubUsername!.toLowerCase(),
      ) &&
      (addedGitHub.length === 0 ||
        after.activeGitHubUsername.toLowerCase() !==
          (live.beforeIdentities?.activeGitHubUsername ?? "").toLowerCase())
    ) {
      signedInGitHubUsernames.push(after.activeGitHubUsername);
    }

    if (signedInGoogleEmails.length === 0 && signedInGitHubUsernames.length === 0) return;
    await recordProfileSignIn(live.profileDir, {
      signedInAt: new Date(this.now()).toISOString(),
      ...(live.session.account_id !== undefined ? { accountId: live.session.account_id } : {}),
      ...(signedInGoogleEmails.length > 0 ? { signedInGoogleEmails } : {}),
      ...(signedInGitHubUsernames.length > 0 ? { signedInGitHubUsernames } : {}),
    }).catch(() => undefined);
  }

  private async awaitWithinDeadline(
    work: Promise<unknown>,
    deadline: number,
    abortOn?: Promise<void>,
  ): Promise<boolean> {
    const remaining = deadline - this.now();
    if (remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remaining);
    });
    const racers: Promise<"done" | "timeout">[] = [
      work.then(
        () => "done" as const,
        () => "done" as const,
      ),
      timedOut,
    ];
    if (abortOn !== undefined) {
      racers.push(abortOn.then(() => "timeout" as const));
    }
    try {
      const winner = await Promise.race(racers);
      return winner === "done";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private end(live: LiveCeremony, reason: string, handoffUrl?: string): Promise<void> {
    live.ended ??= (async () => {
      if (reason !== "finished" && !live.writeAbortController.signal.aborted) {
        live.writeAbortController.abort(new Error(`ceremony ended (${reason})`));
      }
      await this.recordCeremonyIdentityRecency(live).catch(() => undefined);
      if (live.sendHandoff !== null && reason === "finished") {
        // ShareGateway path: publish any broker-fetched one-time
        // `/install/channels?handoff=...` URL server-side on ShareGateway and
        // broadcast zero-URL `{ type: "handoff" }` over WS so the viewer
        // exchanges its authenticated session before the share closes.
        live.sendHandoff(handoffUrl);
        if (this.handoffGraceMs > 0) await this.sleep(this.handoffGraceMs);
      } else if (handoffUrl !== undefined && live.view.browser_location.kind === "host_screen") {
        // Local desktop path: open /install/channels in the OS default browser.
        void this.openExternalUrl(handoffUrl).catch(() => undefined);
      }
      // Helpers first (they are the daemon's own children); then the tab.
      // The display and the browser stay with the broker.
      await live.stopExposure?.().catch(() => undefined);
      await live.tab?.close().catch(() => undefined);
      if (reason !== "finished" && live.request.reservedProfile && live.request.profile) {
        // A detached CLI cannot release an expired reservation. Only remove empty directories.
        await rmdir(live.profileDir).catch(() => undefined);
      }
      // Wait for any join config writes that started before or during handoff,
      // strictly bounded by the pairing deadline so a stalled write never holds
      // the ceremony or CLI waiter past expiry. When the ceremony is already
      // ending for expiry or shutdown, publish the terminal outcome immediately.
      while (reason === "finished" && live.pendingJoinWrites.size > 0) {
        const settledInTime = await this.awaitWithinDeadline(
          Promise.allSettled([...live.pendingJoinWrites]),
          live.deadline,
        );
        if (!settledInTime) break;
      }
      if (
        reason === "finished" &&
        live.session !== null &&
        !this.allConfigsWritten(live) &&
        this.now() < live.deadline
      ) {
        await this.awaitWithinDeadline(this.landClaim(live), live.deadline);
      }
      if (!live.writeAbortController.signal.aborted) {
        live.writeAbortController.abort(new Error(`ceremony ended (${reason})`));
      }
      const configsDone = this.allConfigsWritten(live);
      let outcome: CeremonyTerminalOutcome;
      let settledReason: string;
      if (
        reason === "finished" &&
        live.session !== null &&
        configsDone &&
        live.lastWriteError === null
      ) {
        outcome = "completed";
        settledReason = "finished";
      } else if (live.lastWriteError !== null) {
        outcome = "failed";
        settledReason = live.lastWriteError;
      } else if (reason === "broker shutting down") {
        outcome = "failed";
        settledReason = reason;
      } else {
        outcome = "expired";
        settledReason = reason === "finished" ? "the pairing window closed" : reason;
      }
      this.recordSettledOutcome(live.request.confirmUrl, outcome, settledReason);
      if (this.live === live) this.live = null;
      live.markSettled();
      this.deps.log(
        `[ceremony] sign-in window closed: ${reason}` +
          (live.session === null ? " (no session was written)" : ""),
      );
    })();
    return live.ended;
  }
}

/** `/status`, read with the fields the ceremony acts on. */
export async function pollInstallStatus(
  apiBase: string,
  setupCode: string,
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<InstallStatus> {
  const res = await fetchImpl(`${apiBase}/v1/mcp/install/${encodeURIComponent(setupCode)}/status`);
  if (res.status === 410) return { status: "expired" };
  if (!res.ok) throw new Error(`install status poll failed (HTTP ${res.status})`);
  const body = (await res.json()) as Record<string, unknown>;
  const finished = body.finished === true;
  if (body.status === "claimed" && typeof body.agent_session_token === "string") {
    const preferences = body.install_preferences;
    const googleEmail =
      typeof body.google_email === "string" && body.google_email.trim().length > 0
        ? body.google_email.trim()
        : undefined;
    return {
      status: "claimed",
      agent_session_token: body.agent_session_token,
      account_id: typeof body.account_id === "string" ? body.account_id : "",
      ...(googleEmail !== undefined ? { google_email: googleEmail } : {}),
      ...(preferences !== null && typeof preferences === "object"
        ? { install_preferences: preferences as InstallClaim["preferences"] }
        : {}),
      finished,
    };
  }
  if (body.status === "delivered") {
    return {
      status: "delivered",
      finished,
    };
  }
  if (body.status === "expired") return { status: "expired" };
  return { status: "pending" };
}

/**
 * Retrieve handoff_url from inside the broker's own ceremony tab so the browser
 * attaches the owner's HttpOnly web session cookie alongside the broker's
 * install-scoped capability header. Strictly bounded by timeoutMs.
 */
export async function fetchInstallHandoffThroughTab(
  tab: CeremonyTab | null,
  confirmUrl: string,
  setupCode: string,
  handoffCapability: string,
  timeoutMs = HANDOFF_ATTEMPT_TIMEOUT_MS,
): Promise<FetchInstallHandoffResult> {
  if (tab === null || typeof tab.postJson !== "function") {
    return { kind: "unavailable" };
  }
  let endpoint: string;
  try {
    endpoint = `${new URL(confirmUrl).origin}/v1/mcp/install/${encodeURIComponent(setupCode)}/handoff`;
  } catch {
    return { kind: "unavailable" };
  }
  const res = await tab.postJson(
    endpoint,
    {
      [HANDOFF_CAPABILITY_HEADER]: handoffCapability,
      Accept: "application/json",
    },
    Math.max(1, timeoutMs),
  );
  if (res === null || res.status === 0) {
    return { kind: "retryable", detail: "handoff request timed out or failed" };
  }
  if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
    return { kind: "unavailable" };
  }
  if (res.status < 200 || res.status >= 300) {
    return { kind: "retryable", detail: `HTTP ${res.status}` };
  }
  try {
    const body = JSON.parse(res.bodyText) as Record<string, unknown>;
    if (typeof body.handoff_url === "string" && body.handoff_url.length > 0) {
      return { kind: "ok", handoffUrl: body.handoff_url };
    }
    return { kind: "unavailable" };
  } catch {
    return { kind: "retryable", detail: "malformed handoff JSON" };
  }
}

/** Capability-authenticated handoff URL lookup with bounded timeout. */
export async function fetchInstallHandoff(
  apiBase: string,
  setupCode: string,
  handoffCapability: string,
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  timeoutMs = HANDOFF_ATTEMPT_TIMEOUT_MS,
): Promise<FetchInstallHandoffResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const res = await fetchImpl(
      `${apiBase}/v1/mcp/install/${encodeURIComponent(setupCode)}/handoff`,
      {
        method: "POST",
        headers: {
          [HANDOFF_CAPABILITY_HEADER]: handoffCapability,
          Accept: "application/json",
        },
        signal: controller.signal,
      },
    );
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
      return { kind: "unavailable" };
    }
    if (!res.ok) {
      return { kind: "retryable", detail: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.handoff_url === "string" && body.handoff_url.length > 0) {
      return { kind: "ok", handoffUrl: body.handoff_url };
    }
    return { kind: "unavailable" };
  } catch (error) {
    return {
      kind: "retryable",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function controlRoleFromElement(el: InteractiveElement): string | null {
  if (typeof el.role === "string" && el.role.length > 0) return el.role.toLowerCase();
  const tag = el.tag.toLowerCase();
  if (tag === "a") return "link";
  if (tag === "button" || el.type === "submit") return "button";
  return null;
}

function controlLabelFromElement(el: InteractiveElement): string {
  return (el.visibleText ?? el.ariaLabel ?? el.labelText ?? el.value ?? "").trim();
}

/**
 * Expose a broker ceremony tab remotely via `ShareGateway` (`live-share.ts`)
 * over raw CDP with zero-URL `{ type: "handoff" }` on Finish.
 */
export async function exposeCeremonyDisplay(
  input: {
    profileDir: string;
    callerHasDisplay: boolean;
    namedTunnel?: { hostname: string; port: number };
    confirmUrl?: string;
    setupCode?: string;
    handoffCapability?: string;
    apiBase?: string;
    ttlMs?: number;
    tab?: CeremonyTab;
    onExpired: () => void;
    onHandoffPageReached?: () => void;
    onTunnelRecovered?: (newUrl: string) => void;
  },
  deps: {
    platform?: NodeJS.Platform;
    checkAlreadyVisible?: typeof isCeremonyTabAlreadyVisible;
  } = {},
): Promise<SharedCeremonyExposure> {
  const platform = deps.platform ?? process.platform;
  const checkVisible = deps.checkAlreadyVisible ?? isCeremonyTabAlreadyVisible;
  const localScreen = checkVisible(input.profileDir, input.callerHasDisplay, platform);
  if (localScreen.visible) {
    return { kind: "already_visible", reason: localScreen.reason };
  }

  if (typeof input.tab?.startLiveShare !== "function") {
    return {
      kind: "unshowable",
      reason: "the ceremony tab does not expose a ShareGateway live-share handle",
    };
  }

  let handoffBaseUrl: string | undefined;
  if (typeof input.confirmUrl === "string" && input.confirmUrl.length > 0) {
    try {
      handoffBaseUrl = new URL(input.confirmUrl).origin;
    } catch {
      handoffBaseUrl = undefined;
    }
  }

  const relayAuth: ShareRelayAuth | undefined =
    typeof input.setupCode === "string" &&
    input.setupCode.length > 0 &&
    typeof input.handoffCapability === "string" &&
    input.handoffCapability.length > 0
      ? {
          kind: "ceremony",
          setupCode: input.setupCode,
          handoffCapability: input.handoffCapability,
          ...(typeof input.apiBase === "string" && input.apiBase.length > 0
            ? { apiBase: input.apiBase }
            : {}),
        }
      : undefined;

  try {
    const share = await input.tab.startLiveShare({
      ...(handoffBaseUrl !== undefined ? { handoffBaseUrl } : {}),
      ...(relayAuth !== undefined ? { relayAuth } : {}),
      ...(input.onHandoffPageReached !== undefined
        ? { onHandoffPageReached: input.onHandoffPageReached }
        : {}),
      ...(input.namedTunnel !== undefined ? { namedTunnel: input.namedTunnel } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      onExpired: input.onExpired,
      ...(input.onTunnelRecovered !== undefined
        ? { onTunnelRecovered: input.onTunnelRecovered }
        : {}),
    });
    return {
      kind: "exposed",
      url: share.url,
      stop: share.stop,
      sendHandoff: share.sendHandoff,
      transport: "live_share",
    };
  } catch (err) {
    return {
      kind: "unshowable",
      reason: `starting the live-share viewer failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

/** A ceremony tab is an ordinary Squirewright session the daemon opens for itself. */
export function operatorCeremonyTab(
  operator: Pick<
    OperatorBroker,
    | "open"
    | "rpc"
    | "ceremonyFetchText"
    | "ceremonyReadProviderIdentities"
    | "closeSession"
    | "disconnect"
  > &
    Partial<Pick<OperatorBroker, "ceremonyPostJson" | "ceremonyStartShare">>,
): (
  url: string,
  options?: { profile?: string; background?: boolean; callerHasDisplay?: boolean },
) => Promise<CeremonyTab> {
  return async (url, options) => {
    const principal = { agentId: "connect-ceremony", clientId: `ceremony-${randomUUID()}` };
    let sessionId: string | undefined;
    try {
      const opened = await operator.open(
        principal,
        {
          serviceUrl: url,
          ceremony: true,
          ...(options?.profile ? { profile: options.profile } : {}),
          repl: true,
          ...(options?.background !== undefined ? { background: options.background } : {}),
          ...(options?.callerHasDisplay !== undefined
            ? { callerHasDisplay: options.callerHasDisplay }
            : {}),
        },
        randomUUID(),
      );
      sessionId = opened.sessionId;
      if (sessionId === undefined) {
        const detail = openHandbackDetail(opened.observation);
        throw new Error(
          `The shared browser opened no ceremony tab (the broker minted no live session).` +
            (detail !== "" ? ` ${detail}` : "") +
            ` Re-run \`npx @trusty-squire/mcp connect\`; if it repeats, check broker.log in the ` +
            `private broker socket directory.`,
        );
      }
    } catch (error) {
      await operator.disconnect(principal, true).catch(() => undefined);
      throw error;
    }
    const owned = sessionId;
    return {
      navigate: async (targetUrl: string) => {
        const res = await operator.rpc(
          principal,
          {
            rpcVersion: 1,
            sessionId: owned,
            method: "page.navigate",
            params: { url: targetUrl },
          },
          randomUUID(),
        );
        if (!res.ok) {
          throw new Error(res.error?.message ?? "ceremony navigate failed");
        }
      },
      observe: async () => {
        const res = await operator.rpc(
          principal,
          {
            rpcVersion: 1,
            sessionId: owned,
            method: "page.observe",
            params: { mode: "ax" },
          },
          randomUUID(),
        );
        if (!res.ok) {
          throw new Error(res.error?.message ?? "ceremony observe failed");
        }
        const capture = res.result as { elements?: InteractiveElement[] } | undefined;
        const elements = Array.isArray(capture?.elements) ? capture.elements : [];
        const controls: CeremonyObservedControl[] = [];
        for (const el of elements) {
          if (typeof el.ref !== "string" || el.ref.length === 0) continue;
          controls.push({
            ref: el.ref,
            role: controlRoleFromElement(el),
            label: controlLabelFromElement(el),
          });
        }
        return controls;
      },
      click: async (ref: string) => {
        const res = await operator.rpc(
          principal,
          {
            rpcVersion: 1,
            sessionId: owned,
            method: "page.click",
            params: { target: { kind: "ref", ref } },
          },
          randomUUID(),
        );
        if (!res.ok) {
          throw new Error(res.error?.message ?? "ceremony click failed");
        }
      },
      fetchText: async (targetUrl: string) =>
        await operator.ceremonyFetchText(principal, owned, targetUrl),
      postJson: async (targetUrl: string, headers: Record<string, string>, timeoutMs: number) =>
        typeof operator.ceremonyPostJson === "function"
          ? await operator.ceremonyPostJson(principal, owned, targetUrl, headers, timeoutMs)
          : null,
      readIdentities: async () => await operator.ceremonyReadProviderIdentities(principal, owned),
      ...(typeof operator.ceremonyStartShare === "function"
        ? {
            startLiveShare: (shareOptions) =>
              operator.ceremonyStartShare!(principal, owned, shareOptions),
          }
        : {}),
      close: async () => {
        await operator
          .closeSession(principal, { sessionId: owned }, randomUUID())
          .catch(() => undefined);
        await operator.disconnect(principal, true);
      },
    };
  };
}

// Pull one human-readable line out of a needs-user hand-back observation so
// the message names what the broker actually asked for, not just that it asked.
function openHandbackDetail(observation: unknown): string {
  if (observation === null || typeof observation !== "object") return "";
  const record = observation as Record<string, unknown>;
  for (const key of ["guidance", "hint", "url"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return `${key}: ${value}`;
  }
  return "";
}
