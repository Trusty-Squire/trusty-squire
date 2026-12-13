// google-login.ts — provider session discovery, broker ceremony display
// exposure, and logout helpers for `mcp connect`.
//
// Connect ceremony custody, display exposure, and provider-probe contracts are
// owned by docs/browser-broker.md. The broker daemon runs the ceremony
// (broker/ceremony.ts) and completes it on server-side facts: the claim and
// the person's Finish, both read from the install `/status`.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CHROME_PROFILE_DIR, currentProfileHolderPid, ProfileBusyError } from "./profile.js";
import { loadBetterSqlite3 } from "./sqlite-native.js";
import { connectBroker, resolveBrokerSocket } from "./broker/discovery.js";
import { BrokerRefusal } from "./broker/refusal.js";
import type {
  CeremonyGoogleProbeResult,
  CeremonyRequest,
  CeremonyTab,
  CeremonyView,
} from "./broker/ceremony.js";
import type { BrokerClient } from "./broker/transport.js";
import { ownerTrackedBrowserDisplay } from "./owner-process-reaper.js";
import type { OAuthProviderId } from "./oauth-providers.js";
import {
  createRemoteLoginRig,
  createRemoteLoginVncSecrets,
  exposeRemoteLoginDisplay,
  handoffArtifactName,
  namedTunnelConfig,
  type NamedLoginTunnel,
  registerRemoteLoginRigCleanup,
  sealCeremonyHandoff,
  teardownRemoteLoginRig,
  type RemoteLoginRig,
} from "./remote-login-display.js";
import { drawsWindowsNatively, hasDisplay } from "./display-env.js";
import type { CeremonyDisplayClip } from "./ceremony-window.js";

export { extractOAuthScopes, scopesAreBasic, scrapeGoogleScopePhrases } from "./oauth-scope.js";

export type LoginProxyDisposition = {
  server: string;
  username?: string;
  password?: string;
} | null;

const GOOGLE_ACCOUNT_EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

export function extractGoogleAccountEmail(pageText: string): string | null {
  const chip = /Google Account:[^()]*\(([^)]+)\)/i.exec(pageText);
  if (chip?.[1] !== undefined) {
    const match = GOOGLE_ACCOUNT_EMAIL_RE.exec(chip[1]);
    if (match !== null) return match[0].trim();
  }
  return null;
}

// --- config ------------------------------------------------------------
interface LoginTarget {
  provider: OAuthProviderId;
  label: string;
  cookieOrigin: string;
  /**
   * The markers that survive on DISK, for the read-only profile probe.
   * GitHub's `user_session` is session-scoped and is never written, so reading
   * the store for it reports every signed-in profile as signed out.
   * `dotcom_user` is the row GitHub does persist while signed in, and it is
   * removed on sign-out.
   */
  persistedCookies: readonly string[];
}

const LOGIN_TARGETS: Record<OAuthProviderId, LoginTarget> = {
  google: {
    provider: "google",
    label: "Google",
    cookieOrigin: "https://www.google.com",
    persistedCookies: ["__Secure-1PSID", "SID", "HSID", "SSID", "APISID", "SAPISID"],
  },
  github: {
    provider: "github",
    label: "GitHub",
    cookieOrigin: "https://github.com",
    persistedCookies: ["dotcom_user"],
  },
};

/**
 * Read the providers whose session cookies are present in a profile WITHOUT
 * opening it: no profile lease, no wait for the profile to be free, no Chrome.
 *
 * Chrome keeps the live cookie DB under an exclusive SQLite lock, so this reads
 * a byte copy without taking the profile lease. Presence is only a hint: the
 * caller must confirm a Google marker through the shared broker before it
 * claims the session is live. The post-ceremony probe may use this snapshot
 * while waiting for Chrome to commit fresh cookies.
 */
export async function detectProviderSessionsFromProfile(
  profileDir: string = CHROME_PROFILE_DIR,
): Promise<OAuthProviderId[]> {
  const snapshotDir = await mkdtemp(join(tmpdir(), "ts-cookie-snapshot-"));
  const snapshot = join(snapshotDir, "Cookies");
  try {
    try {
      await copyFile(join(profileDir, "Default", "Cookies"), snapshot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const Database = loadBetterSqlite3();
    const db = new Database(snapshot, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare("select host_key, name, expires_utc from cookies")
        .all() as ProfileCookieRow[];
      return (Object.keys(LOGIN_TARGETS) as OAuthProviderId[]).filter((id) =>
        rows.some((row) => cookieProvesSession(row, LOGIN_TARGETS[id])),
      );
    } finally {
      db.close();
    }
  } finally {
    await rm(snapshotDir, { recursive: true, force: true });
  }
}

/** A feed title confirms Gmail access. Gmail may refuse an authenticated
 * Google account before the inbox has established its own session. */
export const GMAIL_FEED_URL = "https://mail.google.com/mail/u/0/feed/atom";
export const GOOGLE_ACCOUNT_PROBE_URL = "https://myaccount.google.com/personal-info?hl=en";
const GMAIL_FEED_TITLE = /<title>\s*Gmail\s*-\s*Inbox for\s+([^<\s]+@[^<\s]+)\s*<\/title>/i;

/** The account email a Gmail atom feed proves, or null when the response is not
 * a signed-in feed. */
export function gmailFeedAccountEmail(status: number | null, body: string | null): string | null {
  if (status !== 200 || body === null) return null;
  return GMAIL_FEED_TITLE.exec(body)?.[1] ?? null;
}

/** Classify the Gmail feed response. Only a positive answer establishes
 * Google liveness without an account-page check. */
export function googleSessionFromFeed(status: number | null, body: string | null): boolean | null {
  if (status === null) return null;
  if (status === 401 || status === 403) return false;
  if (status !== 200) return null;
  return gmailFeedAccountEmail(status, body) !== null;
}

export type GoogleAccountPageProbe =
  | { readonly state: "signed_in"; readonly email: string; readonly authUserIndex: number }
  | { readonly state: "signed_out" }
  | { readonly state: "unknown" };

/**
 * Inspect a fetched Google Account personal-info page (`/personal-info` or
 * `/u/<n>/personal-info`) and extract the authenticated account chip email and
 * multi-login slot index.
 */
export function googleAccountFromAccountPage(
  status: number,
  finalUrl: string,
  body: string,
  expectedOrigin = "https://myaccount.google.com",
): GoogleAccountPageProbe {
  let url: URL;
  try {
    url = new URL(finalUrl);
  } catch {
    return { state: "unknown" };
  }
  if (
    url.origin === "https://accounts.google.com" &&
    /^\/(?:v\d+\/)?(?:signin|servicelogin|accountchooser)(?:\/|$)/i.test(url.pathname)
  ) {
    return { state: "signed_out" };
  }
  const pathMatch = /^(?:\/u\/(\d+))?\/personal-info\/?$/.exec(url.pathname);
  if (url.origin !== expectedOrigin || pathMatch === null) {
    return { state: "unknown" };
  }
  if (status === 401 || status === 403) return { state: "signed_out" };
  if (status !== 200) return { state: "unknown" };
  const authUserIndex = pathMatch[1] !== undefined ? Number(pathMatch[1]) : 0;
  for (const [, dq, sq] of body.matchAll(
    /<(?:a|button)\b[^>]*\saria-label=(?:"(Google Account:[^"]+)"|'(Google Account:[^']+)')/gi,
  )) {
    const label = dq ?? sq;
    if (label !== undefined) {
      const email = extractGoogleAccountEmail(label);
      if (email !== null) {
        return { state: "signed_in", email, authUserIndex };
      }
    }
  }
  return { state: "unknown" };
}

/** The server-rendered account chip proves the protected page served an
 * authenticated identity. A title or the My Account URL alone is insufficient. */
export function googleSessionFromAccountPage(
  status: number,
  finalUrl: string,
  body: string,
): boolean | null {
  const probed = googleAccountFromAccountPage(status, finalUrl, body);
  if (probed.state === "signed_in") return true;
  if (probed.state === "signed_out") return false;
  return null;
}

/** Check Google's server-side session through the broker daemon that owns the
 * profile. The daemon uses an identity-neutral ceremony tab in the shared
 * Chrome and returns only the liveness state. `null` means the check failed.
 */
export async function probeGoogleSessionInBroker(profileDir: string): Promise<boolean | null> {
  let client: BrokerClient | undefined;
  try {
    client = await connectBroker(resolveBrokerSocket(profileDir), { ceremony: true });
    const fetched = (await client.call("ceremony", {
      action: "probe_google",
    })) as CeremonyGoogleProbeResult | null;
    if (fetched === null || typeof fetched !== "object") return null;
    if (fetched.state === "signed_in") return true;
    if (fetched.state === "signed_out") return false;
    return null;
  } catch {
    return null;
  } finally {
    await client?.release().catch(() => undefined);
  }
}

/** Turn a cookie snapshot into a Google-liveness answer. GitHub remains the
 * snapshot's answer; an unreadable live Google probe is unknown, never a pass.
 */
export async function confirmLiveGoogleProviderSnapshot(
  profileDir: string,
  providers: OAuthProviderId[],
  probe: typeof probeGoogleSessionInBroker = probeGoogleSessionInBroker,
): Promise<OAuthProviderId[] | null> {
  if (!providers.includes("google")) return providers;
  const live = await probe(profileDir);
  if (live === null) return null;
  return live ? providers : providers.filter((provider) => provider !== "google");
}

interface ProfileCookieRow {
  host_key: string;
  name: string;
  expires_utc: number;
}

// Chrome stores expiry as microseconds since 1601-01-01 UTC.
const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000;

function cookieProvesSession(
  row: ProfileCookieRow,
  target: LoginTarget,
  now = Date.now(),
): boolean {
  if (!target.persistedCookies.includes(row.name)) return false;
  const host = new URL(target.cookieOrigin).hostname;
  const matchesHost = row.host_key.startsWith(".")
    ? host === row.host_key.slice(1) || host.endsWith(row.host_key)
    : host === row.host_key;
  if (!matchesHost) return false;
  // Only a row that CARRIES an expiry can be expired. A session cookie records
  // none, and reading its zero as "expired in 1601" rejects a live session.
  if (row.expires_utc === 0) return true;
  return row.expires_utc / 1000 - WINDOWS_EPOCH_OFFSET_MS > now;
}

// Chrome commits dirty cookie rows on its own ~30s timer, so immediately
// after a broker-hosted ceremony the fresh sign-in cookies may still be
// uncommitted inside the browser that holds the profile. Poll the committed
// cookie snapshot past Chrome's commit lag before accepting a negative.
// `awaitProviders` names the providers THIS run must show in the snapshot
// before the poll may accept it early. `null` means the probe itself failed,
// which is not a pass.
export async function probeProviderSessionsAfterCeremony(
  profileDir: string = CHROME_PROFILE_DIR,
  runtime: {
    live?: (profileDir: string) => Promise<OAuthProviderId[]>;
    snapshot?: typeof detectProviderSessionsFromProfile;
    windowMs?: number;
    pollMs?: number;
    awaitProviders?: readonly OAuthProviderId[];
  } = {},
): Promise<OAuthProviderId[] | null> {
  if (runtime.live !== undefined) {
    try {
      return await runtime.live(profileDir);
    } catch (err) {
      if (!(err instanceof ProfileBusyError)) return null;
    }
  }
  const deadline = Date.now() + (runtime.windowMs ?? COOKIE_COMMIT_WINDOW_MS);
  const snapshot = runtime.snapshot ?? detectProviderSessionsFromProfile;
  const awaited = runtime.awaitProviders ?? [];
  let sawSuccessfulRead = false;
  let found: OAuthProviderId[] = [];
  for (;;) {
    let read: OAuthProviderId[] | null = null;
    try {
      read = await snapshot(profileDir);
    } catch {
      read = null;
    }
    if (read !== null) {
      sawSuccessfulRead = true;
      found = read;
    }
    const satisfied =
      sawSuccessfulRead &&
      (awaited.length === 0 ? found.length > 0 : awaited.every((id) => found.includes(id)));
    if (satisfied || Date.now() >= deadline) return sawSuccessfulRead ? found : null;
    await new Promise((resolve) => setTimeout(resolve, runtime.pollMs ?? COOKIE_COMMIT_POLL_MS));
  }
}

const COOKIE_COMMIT_WINDOW_MS = 45_000;
const COOKIE_COMMIT_POLL_MS = 3_000;

export {
  classifyGoogleAuthState,
  extractGoogleHumanChallenge,
  extractGoogleNumberMatch,
  type GoogleAuthState,
  type GoogleHumanChallenge,
} from "./google-auth-state.js";

export { hasDisplay } from "./display-env.js";

export type CeremonyBrowserPlacement =
  | { kind: "host_screen"; display?: string }
  | { kind: "virtual"; url: string }
  | { kind: "unreachable"; reason: string };

export type SharedCeremonyExposure =
  | {
      kind: "exposed";
      url: string;
      stop: () => Promise<void>;
      publishHandoff?: (handoffUrl: string) => void;
      /** Zero-URL `{ type: "handoff" }` broadcast for ShareGateway (`live-share.ts`) viewers. */
      sendHandoff?: (handoffUrl?: string) => boolean;
      /** Transport selected for remote ceremony exposure. */
      transport?: "live_share" | "legacy_novnc";
    }
  | { kind: "already_visible"; reason: string }
  | { kind: "unshowable"; reason: string };

/**
 * Legacy noVNC/x11vnc/websockify ceremony exposure is strictly opt-in via
 * `TRUSTY_SQUIRE_LEGACY_NOVNC=1` while Model B `ShareGateway` (`live-share.ts`)
 * is the default remote exposure path.
 */
export function isLegacyNoVncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TRUSTY_SQUIRE_LEGACY_NOVNC === "1";
}

/**
 * Determine whether the broker's ceremony tab is already visible on the caller's
 * own local display (so no remote viewer exposure is needed).
 *
 * Never treats a remote SSH or non-interactive Session-0 caller (`callerHasDisplay=false`)
 * as `already_visible` — even on macOS or Windows.
 */
export function isCeremonyTabAlreadyVisible(
  profileDir: string,
  callerHasDisplay: boolean,
  platform: NodeJS.Platform = process.platform,
): { visible: true; reason: string } | { visible: false } {
  if (!callerHasDisplay) return { visible: false };
  if (drawsWindowsNatively(platform)) {
    return { visible: true, reason: "this machine draws its windows natively" };
  }
  const holder = holderCeremonyDisplay(profileDir);
  if (holder.kind === "named" && !holder.owned) {
    return {
      visible: true,
      reason: "it runs on this machine's own screen, which you are signed in at",
    };
  }
  return { visible: false };
}

export async function exposeSharedBrokerCeremonyDisplay(
  profileDir: string,
  onExpired?: () => void,
  windowControl?: {
    showPhone: () => Promise<CeremonyDisplayClip>;
    restore: () => Promise<void>;
  },
  callerHasDisplay: boolean = hasDisplay(),
  namedTunnel: NamedLoginTunnel | null = namedTunnelConfig(),
): Promise<SharedCeremonyExposure> {
  const holder = holderCeremonyDisplay(profileDir);
  if (holder.kind === "unnamed")
    return drawsWindowsNatively()
      ? { kind: "already_visible", reason: "this machine draws its windows natively" }
      : { kind: "unshowable", reason: holder.reason };
  if (!holder.owned && callerHasDisplay)
    return {
      kind: "already_visible",
      reason: "it runs on this machine's own screen, which you are signed in at",
    };
  const authFile = holder.authFile;
  let rig: RemoteLoginRig | undefined;
  let clip: CeremonyDisplayClip | undefined;
  try {
    rig = createRemoteLoginRig(namedTunnel);
    createRemoteLoginVncSecrets(rig);
    rig.display = holder.display;
    if (authFile !== null) rig.authFile = authFile;
    clip = await windowControl?.showPhone();
  } catch (err) {
    if (rig !== undefined) await teardownRemoteLoginRig(rig).catch(() => undefined);
    await windowControl?.restore().catch(() => undefined);
    return {
      kind: "unshowable",
      reason: `preparing the noVNC rig failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  const exposureRig = rig;
  const removeCleanup = registerRemoteLoginRigCleanup(exposureRig, () => windowControl?.restore, {
    ...(onExpired !== undefined ? { onExpired } : {}),
  });
  let url: string;
  try {
    url = await exposeRemoteLoginDisplay(rig, clip, namedTunnel);
  } catch (err) {
    removeCleanup();
    await teardownRemoteLoginRig(rig).catch(() => undefined);
    await windowControl?.restore().catch(() => undefined);
    return {
      kind: "unshowable",
      reason: `the noVNC attach failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  return {
    kind: "exposed",
    url,
    transport: "legacy_novnc",
    publishHandoff: (handoffUrl: string) => {
      if (
        exposureRig.webDir === undefined ||
        exposureRig.handoffSecret === undefined ||
        exposureRig.vncPassword === undefined
      ) {
        return;
      }
      try {
        const artifact = handoffArtifactName(exposureRig.handoffSecret, exposureRig.vncPassword);
        const sealed = sealCeremonyHandoff(
          handoffUrl,
          exposureRig.handoffSecret,
          exposureRig.vncPassword,
        );
        writeFileSync(join(exposureRig.webDir, artifact), JSON.stringify(sealed), { mode: 0o600 });
      } catch {
        // Best-effort sealed handoff signal for the authenticated noVNC viewer.
      }
    },
    stop: async () => {
      // Helpers only: the display and the browser belong to the broker daemon.
      removeCleanup();
      try {
        await teardownRemoteLoginRig(exposureRig);
      } finally {
        await windowControl?.restore();
      }
    },
  };
}

type HolderCeremonyDisplay =
  | { kind: "named"; display: string; authFile: string | null; owned: boolean }
  | { kind: "unnamed"; reason: string };

function holderCeremonyDisplay(profileDir: string): HolderCeremonyDisplay {
  const holderPid = currentProfileHolderPid(profileDir);
  if (holderPid === null)
    return {
      kind: "unnamed",
      reason: "no live browser process holds the profile, so its display could not be discovered",
    };
  const tracked = ownerTrackedBrowserDisplay(profileDir, holderPid);
  const env = tracked === null ? readProcessTreeDisplay(holderPid) : null;
  const display = tracked?.display ?? env?.DISPLAY;
  const authFile = tracked?.authFile ?? env?.XAUTHORITY;
  if (display === undefined)
    return {
      kind: "unnamed",
      reason:
        "the browser holding the profile runs without a DISPLAY in its launch record or process tree",
    };
  return {
    kind: "named",
    display,
    authFile: authFile ?? null,
    owned: authFile !== undefined && isOwnedLoginRigXauthority(authFile),
  };
}

function isOwnedLoginRigXauthority(authFile: string): boolean {
  return basename(dirname(authFile)).startsWith("tsq-login-");
}

function readProcessTreeDisplay(holderPid: number): NodeJS.ProcessEnv | null {
  const pending = [holderPid];
  const seen = new Set<number>();
  let displayOnly: NodeJS.ProcessEnv | null = null;
  for (const pid of pending) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const env = readProcessEnvironment(pid);
    if (env?.DISPLAY !== undefined && env.XAUTHORITY !== undefined) return env;
    if (env?.DISPLAY !== undefined) displayOnly ??= env;
    try {
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        try {
          const children = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
          pending.push(...children.trim().split(/\s+/).filter(Boolean).map(Number));
        } catch {
          // Thread exited during discovery.
        }
      }
    } catch {
      // Process exited, or /proc is unavailable.
    }
  }
  return displayOnly;
}

function readProcessEnvironment(pid: number): NodeJS.ProcessEnv | null {
  if (process.platform !== "linux") return null;
  try {
    const raw = readFileSync(join("/proc", String(pid), "environ"));
    const env: NodeJS.ProcessEnv = {};
    for (const entry of raw.toString("utf-8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  } catch {
    return null;
  }
}

const PROVIDER_LOGOUT_URLS: Record<OAuthProviderId, string> = {
  google: "https://accounts.google.com/Logout",
  github: "https://github.com/logout",
};

const GITHUB_SIGN_OUT_CONTROL_NAME = "Sign out";

export function sharedBrowserDisclosureWarning(placement: CeremonyBrowserPlacement): string | null {
  if (placement.kind !== "host_screen") return null;
  return "Trusty Squire will keep opening tabs in this browser — the one you're using.";
}

// A deferred --force-relogin clear runs through the very tab the ceremony
// opened: Squirewright page.navigate + (for GitHub) page.observe({ mode: "ax" })
// + page.click on the Sign out control. Best-effort by design.
export async function logoutProvidersThroughSession(
  tab: Pick<CeremonyTab, "navigate" | "observe" | "click">,
  confirmUrl: string,
  providers: readonly OAuthProviderId[],
): Promise<void> {
  for (const provider of providers) {
    try {
      await tab.navigate(PROVIDER_LOGOUT_URLS[provider]);
      if (provider === "github") {
        let signedOut = false;
        try {
          const controls = await tab.observe();
          const wanted = GITHUB_SIGN_OUT_CONTROL_NAME.toLowerCase();
          const signOut = controls.find(
            (control) =>
              (control.role === "button" || control.role === "link") &&
              control.label.trim().toLowerCase().startsWith(wanted),
          );
          if (signOut !== undefined) {
            await tab.click(signOut.ref);
            signedOut = true;
          }
        } catch {
          signedOut = false;
        }
        if (!signedOut) {
          console.error(
            `[login] GitHub's logout page did not show a Sign out control in the shared ` +
              `browser — it may already be signed out. Continuing.`,
          );
        }
      }
    } catch (err) {
      console.error(
        `[login] could not sign out of ${provider} in the shared browser ` +
          `(${err instanceof Error ? err.message : String(err)}) — continuing.`,
      );
    }
  }
  try {
    await tab.navigate(confirmUrl);
  } catch (err) {
    console.error(
      `[login] could not return the shared browser's tab to the confirm page ` +
        `(${err instanceof Error ? err.message : String(err)}) — open it there to continue.`,
    );
  }
}

export async function requestBrokerCeremony(
  profileDir: string,
  request: CeremonyRequest,
): Promise<CeremonyView> {
  const client = await connectBroker(resolveBrokerSocket(profileDir), { ceremony: true });
  try {
    return (await client.call("ceremony", request)) as CeremonyView;
  } catch (err) {
    if (err instanceof BrokerRefusal && err.code === "unknown_method") {
      throw new BrokerRefusal(
        "broker_outdated",
        "The browser service running on this machine is older than this connect and cannot " +
          "host the sign-in. Restart it (Linux: `systemctl --user restart 'trusty-squire-broker*'`; " +
          "macOS: `launchctl kickstart -k gui/$(id -u)/ai.trustysquire.trusty-squire-broker`) " +
          "and run connect again",
      );
    }
    throw err;
  } finally {
    await client.release().catch(() => undefined);
  }
}
