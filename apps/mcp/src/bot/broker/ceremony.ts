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
// One ceremony at a time per broker. A second `connect` while it is live gets
// the same sign-in back instead of a competing tab on the same display.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CeremonyDisplayClip } from "../ceremony-window.js";
import type { InteractiveElement } from "../driver/types.js";
import {
  exposeSharedBrokerCeremonyDisplay,
  GMAIL_FEED_URL,
  GOOGLE_ACCOUNT_PROBE_URL,
  googleSessionFromAccountPage,
  googleSessionFromFeed,
  isCeremonyTabAlreadyVisible,
  isLegacyNoVncEnabled,
  type CeremonyBrowserPlacement,
  type SharedCeremonyExposure,
} from "../google-login.js";
import { namedTunnelConfig } from "../remote-login-display.js";
import type { OAuthProviderId } from "../oauth-providers.js";
import type { SessionData } from "../../session.js";
import {
  ceremonyFinalizePlanSchema,
  agentConfigPlanSchema,
  type AgentConfigPlan,
  type CeremonyFinalizePlan,
  type InstallClaim,
} from "../../install/ceremony-finalize.js";
import { recordProfileSignIn, type DiscoveredGoogleAccount } from "../provider-identity.js";
import type { OperatorBroker } from "./operator.js";

const oauthProvider = z.enum(["google", "github"]);

export const ceremonyStartSchema = z
  .object({
    action: z.literal("start"),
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
    // background without opening Chrome or starting noVNC.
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
  z.object({ action: z.literal("get") }).strict(),
  z.object({ action: z.literal("join"), agentConfigs: z.array(agentConfigPlanSchema) }).strict(),
  z.object({ action: z.literal("probe_google") }).strict(),
]);
export type CeremonyRequest = z.infer<typeof ceremonyRequestSchema>;

/** What a ceremony call answers for start/get/join. */
export type CeremonyView =
  | { state: "none" }
  | {
      state: "live";
      confirm_url: string;
      browser_location:
        | Exclude<CeremonyBrowserPlacement, { kind: "unreachable" }>
        | { kind: "none" };
      // True when this call joined a ceremony that was already running.
      reused: boolean;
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
    namedTunnel?: { hostname: string; port: number };
    ttlMs?: number;
    onExpired?: () => void;
  }): Promise<CeremonyLiveShareHandle>;
  windowControl: {
    showPhone(): Promise<CeremonyDisplayClip>;
    restore(): Promise<void>;
  };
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
    options?: { background?: boolean; callerHasDisplay?: boolean },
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
    ttlMs?: number;
    tab?: CeremonyTab;
    onExpired: () => void;
    windowControl: { showPhone: () => Promise<CeremonyDisplayClip>; restore: () => Promise<void> };
  }): Promise<SharedCeremonyExposure>;
  pollStatus(apiBase: string, setupCode: string): Promise<InstallStatus>;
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
  openExternalUrl?: (url: string) => Promise<void>;
}

interface LiveCeremony {
  request: CeremonyStartRequest;
  finalize: CeremonyFinalizePlan;
  view: Extract<CeremonyView, { state: "live" }>;
  tab: CeremonyTab | null;
  beforeIdentities: CeremonyProviderIdentitySnapshot | null;
  stopExposure: (() => Promise<void>) | null;
  publishHandoff: ((handoffUrl: string) => void) | null;
  sendHandoff: ((handoffUrl?: string) => boolean) | null;
  deadline: number;
  claim: InstallClaim | null;
  session: SessionData | null;
  ended: Promise<void> | null;
}

const POLL_INTERVAL_MS = 3_000;
const HANDOFF_GRACE_MS = 2_500;
const HANDOFF_RETRY_INTERVAL_MS = 500;
const HANDOFF_ATTEMPT_TIMEOUT_MS = 5_000;

function sameConfig(a: AgentConfigPlan, b: AgentConfigPlan): boolean {
  return (
    a.target === b.target &&
    a.configPath === b.configPath &&
    a.agentIdentity === b.agentIdentity &&
    a.profileDir === b.profileDir
  );
}

function validClip(clip: unknown): clip is CeremonyDisplayClip {
  if (clip === null || typeof clip !== "object") return false;
  const record = clip as Record<string, unknown>;
  return (
    ["left", "top", "width", "height"].every((key) => Number.isInteger(record[key])) &&
    (record.left as number) >= 0 &&
    (record.top as number) >= 0 &&
    (record.width as number) > 0 &&
    (record.height as number) > 0
  );
}

export class BrokerCeremonyHost {
  private live: LiveCeremony | null = null;
  private starting: Promise<CeremonyView> | null = null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly handoffGraceMs: number;
  private readonly handoffRetryIntervalMs: number;
  private readonly handoffAttemptTimeoutMs: number;
  private readonly openExternalUrl: (url: string) => Promise<void>;
  private readonly fetchHandoff: (
    apiBase: string,
    setupCode: string,
    handoffCapability: string,
    context?: FetchInstallHandoffContext,
  ) => Promise<FetchInstallHandoffResult>;

  constructor(private readonly deps: CeremonyHostDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.handoffGraceMs = deps.handoffGraceMs ?? HANDOFF_GRACE_MS;
    this.handoffRetryIntervalMs =
      deps.handoffRetryIntervalMs ?? Math.min(this.pollIntervalMs, HANDOFF_RETRY_INTERVAL_MS);
    this.handoffAttemptTimeoutMs = deps.handoffAttemptTimeoutMs ?? HANDOFF_ATTEMPT_TIMEOUT_MS;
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
    if (request.action === "get") return this.current();
    if (request.action === "probe_google") return await this.probeGoogle();
    if (request.action === "join") {
      await this.starting?.catch(() => undefined);
      while (this.live?.ended) await this.live.ended;
      return this.live === null
        ? { state: "none" }
        : await this.join(this.live, request.agentConfigs);
    }
    return await this.start(request);
  }

  /** Probe Google's server-side session through the broker's shared Chrome cookie jar.
   * Account and inbox content stay inside the broker. */
  async probeGoogle(): Promise<CeremonyGoogleProbeResult> {
    let tab: CeremonyTab | null = null;
    try {
      tab = await this.deps.openTab("about:blank");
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

  current(): CeremonyView {
    return this.live === null || this.live.ended !== null ? { state: "none" } : this.live.view;
  }

  /** Start the ceremony, or join the one already running. */
  async start(request: CeremonyStartRequest): Promise<CeremonyView> {
    while (this.live?.ended) await this.live.ended;
    if (this.live !== null) {
      return await this.join(
        this.live,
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
    configs: readonly AgentConfigPlan[],
    twoCaptchaKey?: string,
  ): Promise<CeremonyView> {
    const added = configs.filter(
      (config) => !live.finalize.agentConfigs.some((known) => sameConfig(known, config)),
    );
    if (live.session !== null && added.length > 0) {
      await this.deps.writeAgentConfigs(added, live.session);
    }
    live.finalize = {
      ...live.finalize,
      agentConfigs: [...live.finalize.agentConfigs, ...added],
      ...(live.finalize.twoCaptchaKey === undefined && twoCaptchaKey !== undefined
        ? { twoCaptchaKey }
        : {}),
    };
    this.deps.log("[ceremony] a later connect joined the live sign-in");
    return { ...live.view, reused: true };
  }

  private async open(request: CeremonyStartRequest): Promise<CeremonyView> {
    const deadline = this.now() + request.ttlMs;
    if (request.skipBrowser === true) {
      const live: LiveCeremony = {
        request,
        finalize: request.finalize,
        view: {
          state: "live",
          confirm_url: request.confirmUrl,
          browser_location: { kind: "none" },
          reused: false,
        },
        tab: null,
        beforeIdentities: null,
        stopExposure: null,
        publishHandoff: null,
        sendHandoff: null,
        deadline,
        claim: null,
        session: null,
        ended: null,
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
      background: !request.callerHasDisplay,
      callerHasDisplay: request.callerHasDisplay,
    });
    let exposure: SharedCeremonyExposure;
    try {
      if (request.forceReloginProviders?.length) {
        await this.deps.logoutProviders(tab, request.confirmUrl, request.forceReloginProviders);
      }
      const beforeIdentities = (await tab.readIdentities?.().catch(() => null)) ?? null;
      let live: LiveCeremony | null = null;
      exposure = await this.deps.expose({
        profileDir: this.deps.profileDir,
        callerHasDisplay: request.callerHasDisplay,
        ...(request.namedTunnel !== undefined ? { namedTunnel: request.namedTunnel } : {}),
        confirmUrl: request.confirmUrl,
        ttlMs: request.ttlMs,
        tab,
        // The rig's own lifetime is a backstop past the pairing window; if it
        // ever fires, the ceremony it belongs to is over.
        onExpired: () => {
          if (live !== null) void this.end(live, "the sign-in window outlived its own bound");
        },
        windowControl: {
          showPhone: async () => {
            const clip = await tab.windowControl.showPhone();
            if (!validClip(clip)) throw new Error("broker did not return ceremony window bounds");
            return clip;
          },
          restore: async () => {
            await tab.windowControl.restore();
          },
        },
      });
      if (exposure.kind === "unshowable") {
        await tab.close().catch(() => undefined);
        this.deps.log(`[ceremony] the sign-in tab cannot be shown here: ${exposure.reason}`);
        return { state: "unshowable", confirm_url: request.confirmUrl, reason: exposure.reason };
      }
      live = {
        request,
        finalize: request.finalize,
        view: {
          state: "live",
          confirm_url: request.confirmUrl,
          browser_location:
            exposure.kind === "exposed"
              ? { kind: "virtual", url: exposure.url }
              : { kind: "host_screen" },
          reused: false,
        },
        tab,
        beforeIdentities,
        stopExposure: exposure.kind === "exposed" ? exposure.stop : null,
        publishHandoff: exposure.kind === "exposed" ? (exposure.publishHandoff ?? null) : null,
        sendHandoff: exposure.kind === "exposed" ? (exposure.sendHandoff ?? null) : null,
        deadline,
        claim: null,
        session: null,
        ended: null,
      };
      this.live = live;
    } catch (error) {
      await tab.close().catch(() => undefined);
      throw error;
    }
    this.deps.log(
      `[ceremony] sign-in open (${this.live.view.browser_location.kind}); waiting for the claim and Finish`,
    );
    void this.run(this.live);
    return this.live.view;
  }

  private async run(live: LiveCeremony): Promise<void> {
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
          await this.end(live, live.session === null ? "the install link expired" : "finished");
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
        if (finished && live.session !== null && (await this.requestedProviderPresent(live))) {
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
        await this.sleep(this.pollIntervalMs);
      }
      if (this.live === live) await this.end(live, "the pairing window closed");
    } finally {
      clearTimeout(expiry);
    }
  }

  // The token is delivered exactly once, so a failed write is retried on every
  // poll rather than abandoned.
  private async landClaim(live: LiveCeremony): Promise<void> {
    if (live.claim === null || live.session !== null) return;
    try {
      const plan = live.finalize;
      const session = await this.deps.finalize(plan, live.claim, this.deps.profileDir);
      let written = plan.agentConfigs;
      while (true) {
        const pending = live.finalize.agentConfigs.filter(
          (config) => !written.some((known) => sameConfig(known, config)),
        );
        if (pending.length === 0) break;
        await this.deps.writeAgentConfigs(pending, session);
        written = [...written, ...pending];
      }
      live.session = session;
      this.deps.log("[ceremony] session written");
    } catch (error) {
      this.deps.log(
        `[ceremony] writing the claimed session failed (will retry): ${error instanceof Error ? error.message : String(error)}`,
      );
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
      .detectProviders(this.deps.profileDir)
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
    await recordProfileSignIn(this.deps.profileDir, {
      signedInAt: new Date(this.now()).toISOString(),
      ...(live.session.account_id !== undefined ? { accountId: live.session.account_id } : {}),
      ...(signedInGoogleEmails.length > 0 ? { signedInGoogleEmails } : {}),
      ...(signedInGitHubUsernames.length > 0 ? { signedInGitHubUsernames } : {}),
    }).catch(() => undefined);
  }

  private end(live: LiveCeremony, reason: string, handoffUrl?: string): Promise<void> {
    live.ended ??= (async () => {
      await this.recordCeremonyIdentityRecency(live).catch(() => undefined);
      if (live.sendHandoff !== null && reason === "finished") {
        // Default ShareGateway path: publish any broker-fetched one-time
        // `/install/channels?handoff=...` URL server-side on ShareGateway and
        // broadcast zero-URL `{ type: "handoff" }` over WS so the viewer
        // exchanges its authenticated session before the share closes.
        live.sendHandoff(handoffUrl);
        if (this.handoffGraceMs > 0) await this.sleep(this.handoffGraceMs);
      } else if (handoffUrl !== undefined) {
        if (live.publishHandoff !== null) {
          // Legacy noVNC path (`TRUSTY_SQUIRE_LEGACY_NOVNC=1`): serve the sealed
          // handoff artifact so the outer viewer tab transitions into
          // /install/channels before websockify stops.
          live.publishHandoff(handoffUrl);
          if (this.handoffGraceMs > 0) await this.sleep(this.handoffGraceMs);
        } else if (live.view.browser_location.kind === "host_screen") {
          // Local desktop path: open /install/channels in the OS default browser.
          void this.openExternalUrl(handoffUrl).catch(() => undefined);
        }
      }
      // Helpers first (they are the daemon's own children); then the tab.
      // The display and the browser stay with the broker.
      await live.stopExposure?.().catch(() => undefined);
      await live.tab?.close().catch(() => undefined);
      if (this.live === live) this.live = null;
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
 * Expose a broker ceremony tab remotely.
 *
 * - Default (Model B Phase 2): uses `ShareGateway` (`live-share.ts`) over raw
 *   CDP with zero-URL `{ type: "handoff" }` on Finish.
 * - Legacy fallback: strictly behind `TRUSTY_SQUIRE_LEGACY_NOVNC=1`, delegates
 *   to `x11vnc`/`websockify`/noVNC (`exposeSharedBrokerCeremonyDisplay`).
 */
export async function exposeCeremonyDisplay(
  input: {
    profileDir: string;
    callerHasDisplay: boolean;
    namedTunnel?: { hostname: string; port: number };
    confirmUrl?: string;
    ttlMs?: number;
    tab?: CeremonyTab;
    onExpired: () => void;
    windowControl: { showPhone: () => Promise<CeremonyDisplayClip>; restore: () => Promise<void> };
  },
  deps: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    exposeLegacyNoVnc?: typeof exposeSharedBrokerCeremonyDisplay;
    checkAlreadyVisible?: typeof isCeremonyTabAlreadyVisible;
  } = {},
): Promise<SharedCeremonyExposure> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  if (isLegacyNoVncEnabled(env)) {
    const legacyExpose = deps.exposeLegacyNoVnc ?? exposeSharedBrokerCeremonyDisplay;
    return await legacyExpose(
      input.profileDir,
      input.onExpired,
      input.windowControl,
      input.callerHasDisplay,
      input.namedTunnel ?? namedTunnelConfig(env),
    );
  }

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

  try {
    const share = await input.tab.startLiveShare({
      ...(handoffBaseUrl !== undefined ? { handoffBaseUrl } : {}),
      ...(input.namedTunnel !== undefined ? { namedTunnel: input.namedTunnel } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      onExpired: input.onExpired,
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
    | "ceremonyWindowControl"
    | "closeSession"
    | "disconnect"
  > &
    Partial<Pick<OperatorBroker, "ceremonyPostJson" | "ceremonyStartShare">>,
): (
  url: string,
  options?: { background?: boolean; callerHasDisplay?: boolean },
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
    const windowControl = operator.ceremonyWindowControl(principal, owned);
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
            startLiveShare: async (shareOptions?: {
              handoffBaseUrl?: string;
              namedTunnel?: { hostname: string; port: number };
              ttlMs?: number;
              onExpired?: () => void;
            }) => await operator.ceremonyStartShare!(principal, owned, shareOptions),
          }
        : {}),
      windowControl,
      close: async () => {
        await windowControl.restore().catch(() => undefined);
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
