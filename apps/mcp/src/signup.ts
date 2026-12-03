// Embedded Signup-as-a-Service entry point (`@trusty-squire/mcp/signup`).
//
// Lets embedding applications (such as Grunt) run Trusty Squire's Google
// sign-in and automated website signup + API key capture. The kit owns no
// browser profile: it connects to the machine's one broker for the profile,
// reusing it or starting it under the existing launch rules, and drives there.
// Captured keys and invented logins return over that connection to the
// caller's in-process callbacks; they are never written to the hosted vault.

import { randomUUID } from "node:crypto";
import { getDomain } from "tldts";
import { installInitiate, issueMachineToken, type InstallAsnPayload } from "./api-client.js";
import { detectAsn } from "./bot/asn.js";
import { readBrokerAccountBinding } from "./bot/broker/account-binding.js";
import type { CeremonyRequest, CeremonyView } from "./bot/broker/ceremony.js";
import { resolveBrokerSocket } from "./bot/broker/discovery.js";
import { OperatorForwarder } from "./bot/broker/forwarder.js";
import type { BrokerNotifier } from "./bot/broker/transport.js";
import { hasDisplay } from "./bot/display-env.js";
import {
  confirmLiveGoogleProviderSnapshot,
  detectProviderSessionsFromProfile,
  requestBrokerCeremony,
} from "./bot/google-login.js";
import type {
  SafeControlV2,
  SafePageSemanticsV2,
  SafeStageV2,
} from "./bot/compact-observation-v2.js";
import type { OAuthProviderId } from "./bot/oauth-providers.js";
import type { DriveHandoff, DriveStatus, WireRow } from "./bot/operate-drive.js";
import { currentProfileDir } from "./bot/profile-path.js";
import type { NeedsUserLogin, Observation } from "./bot/provision-session.js";
import { namedTunnelConfig, type NamedLoginTunnel } from "./bot/remote-login-display.js";
import type { DriveTrajectoryStep } from "./bot/session/model.js";
import { PAIRING_TOKEN_TTL_MS } from "./pairing-ttl.js";
import { openSessionStorage, type SessionData } from "./session.js";
import type { DeliveredCredential, SignupCapture, SignupStore } from "./tools/provision-drive.js";
import {
  redactSecrets,
  redactUnknownSecrets,
  SignupConfigError,
  type SignupConfigErrorCode,
} from "./signup/isolation.js";
import {
  clearSignupSession,
  DEFAULT_SIGNUP_API_BASE_URL,
  DEFAULT_SIGNUP_REGISTRY_BASE_URL,
  isCompleteSignupSession,
  readSignupSession,
  resolveDefaultSignupApiBaseUrl,
  writeSignupSession,
  type SignupSession,
} from "./signup/session-store.js";

export {
  clearSignupSession,
  DEFAULT_SIGNUP_API_BASE_URL,
  DEFAULT_SIGNUP_REGISTRY_BASE_URL,
  isCompleteSignupSession,
  readSignupSession,
  redactSecrets,
  redactUnknownSecrets,
  SignupConfigError,
  writeSignupSession,
};
export type {
  DriveStatus,
  DriveTrajectoryStep,
  OAuthProviderId,
  SafeControlV2,
  SafePageSemanticsV2,
  SafeStageV2,
  SignupConfigErrorCode,
  SignupSession,
  WireRow,
};

const DEFAULT_AGENT_IDENTITY = "embedded-signup";
const DEFAULT_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_MAX_SIGNUP_HANDOFFS = 10;

export type SignupBrowserLocation =
  | { kind: "none" }
  | { kind: "host_screen" }
  | { kind: "virtual"; url: string }
  | { kind: "unreachable"; reason: string };

export interface SignupCeremonyOpenInfo {
  confirmUrl: string;
  setupCode: string;
  browserLocation: SignupBrowserLocation;
}

export interface ConnectSignupProfileOptions {
  /** Optional file path where the resulting `SignupSession` is persisted with 0600 permissions. */
  sessionPath?: string;
  /** Optional callback invoked with the established `SignupSession`. */
  onSessionSaved?: (session: SignupSession) => Promise<void> | void;
  /** Trusty Squire API base URL. Defaults to `TRUSTY_SQUIRE_API_BASE` or production API. */
  apiBaseUrl?: string;
  /** Trusty Squire registry base URL. Defaults to production managed registry. */
  registryBaseUrl?: string;
  /** App identity passed to install initiation (e.g. `"grunt"`). Defaults to `"embedded-signup"`. */
  agentIdentity?: string;
  /** Sign out of Google in the sign-in tab first so the user can choose an account. */
  forceRelogin?: boolean;
  /** Inbox OTP reading consent recorded on the account session. Defaults to the install's choice. */
  consentOperatorInboxOtp?: boolean;
  /** Whether to wait for the user to click Finish after claiming the install. Defaults to true. */
  waitForFinish?: boolean;
  /** Maximum time to wait for sign-in completion. Defaults to 15 minutes (`PAIRING_TOKEN_TTL_MS`). */
  timeoutMs?: number;
  /** Status poll interval in milliseconds. Defaults to 1500ms. */
  pollIntervalMs?: number;
  /** Optional abort signal to stop waiting for sign-in. */
  signal?: AbortSignal;
  /** Optional named tunnel config for headless Linux noVNC display exposure. */
  namedTunnel?: NamedLoginTunnel | null;
  /** Called as soon as the sign-in tab is open and visible (or reachable via noVNC). */
  onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
}

export interface EnsureSignupSessionOptions extends ConnectSignupProfileOptions {
  /** Optional already-loaded session to validate before starting a sign-in ceremony. */
  existingSession?: SignupSession | null;
}

export type SignupConnectResult =
  | {
      status: "connected" | "already_connected";
      session: SignupSession;
      providers: OAuthProviderId[];
      browserLocation: SignupBrowserLocation;
      /** Set only if saving the session to sessionPath/onSessionSaved failed. The session is still returned. */
      sessionSaveError?: string;
    }
  | {
      status: "expired" | "timed_out" | "cancelled";
      confirmUrl: string;
      browserLocation: SignupBrowserLocation;
      reason: string;
    }
  | {
      status: "unshowable";
      confirmUrl: string;
      browserLocation: { kind: "unreachable"; reason: string };
      reason: string;
    };

export interface SignupConnectRuntime {
  fetchImpl?: typeof fetch;
  detectAsn?: () => Promise<InstallAsnPayload | null>;
  issueMachineToken?: typeof issueMachineToken;
  installInitiate?: typeof installInitiate;
  /** The broker's sign-in ceremony for the machine's profile. */
  requestCeremony?: (request: CeremonyRequest) => Promise<CeremonyView>;
  /** The account the profile's broker is bound to, or null when none. */
  readProfileAccount?: () => Promise<string | null>;
  /** Squire's account session store entry (the current account when no id is given). */
  readAccountSession?: (accountId?: string) => Promise<SessionData | null>;
  /** Live provider sessions in the profile, or null when that cannot be read. */
  detectProviders?: () => Promise<OAuthProviderId[] | null>;
  hasDisplay?: () => boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface CapturedCredential {
  kind: "api_key" | "login";
  service: string;
  url: string;
  fields: Record<string, string>;
  fieldNames: string[];
  source: "extract" | "invented_login";
  observedHosts: string[];
  capturedAt: string;
}

export interface CapturedCredentialMetadata {
  kind: "api_key" | "login";
  service: string;
  url: string;
  captured: true;
  fieldNames: string[];
  source: "extract" | "invented_login";
  observedHosts: string[];
}

export type SignupStatus =
  | "completed"
  | "needs_human"
  | "low_confidence"
  | "needs_input"
  | "stuck"
  | "budget_exceeded"
  | "cancelled"
  | "failed";

export type SignupHandoffStatus = "needs_input" | "low_confidence" | "needs_human";

export interface SignupObservationSummary {
  url: string;
  safe_table?: ReadonlyArray<SafeControlV2 | WireRow>;
  stage?: SafeStageV2;
  semantic?: SafePageSemanticsV2;
  oauth?: Observation["oauth"];
  needs_user?: NeedsUserLogin;
  native_dialog_notices?: string[];
  navigated?: true;
}

export interface SignupHandoffEvent {
  status: SignupHandoffStatus;
  driveStatus: DriveStatus;
  url: string;
  attempt: number;
  question?: string;
  options?: Record<string, string>;
  probabilities?: Record<string, number>;
  field?: string;
  needsUser?: DriveHandoff["needs_user"];
  oauth?: DriveHandoff["oauth"];
  observation?: SignupObservationSummary;
  message?: string;
  remaining?: string;
  reason?: string;
}

export interface SignupHandoffResponse {
  answer?: string | undefined;
  facts?: Record<string, string> | undefined;
  resume?: boolean | undefined;
}

export type SignupHandoffCallback = (
  handoff: SignupHandoffEvent,
) => Promise<SignupHandoffResponse | null | undefined> | SignupHandoffResponse | null | undefined;

export interface SignupResult {
  status: SignupStatus;
  service: string;
  url: string;
  captured: boolean;
  credentials: CapturedCredentialMetadata[];
  steps: number;
  seconds: number;
  jevCalls: number;
  driveStatus?: DriveStatus;
  done?: string;
  remaining?: string;
  reason?: string;
  message?: string;
  question?: string;
  options?: Record<string, string>;
  probabilities?: Record<string, number>;
  field?: string;
  needsUser?: DriveHandoff["needs_user"];
  oauth?: DriveHandoff["oauth"];
  observation?: SignupObservationSummary;
  trajectory: DriveTrajectoryStep[];
}

export interface CreateSignupSessionOptions {
  /** Target website signup or dashboard URL. Optional here if supplied on the first `drive()` call. */
  url?: string;
  /** Logical service name for metadata (defaults to registrable domain of `url`). */
  service?: string;
  /** Initial facts bag supplied to Jev for form filling (merged with per-`drive()` facts). */
  facts?: Record<string, string>;
  /** Authenticated `SignupSession` (from `connectSignupProfile` / `ensureSignupSession`). */
  session?: SignupSession;
  /** Alternative to `session`: session file path to load from. */
  sessionPath?: string;
  /** In-process callback that receives raw captured credentials. Required. */
  onCredentialCaptured: (credential: CapturedCredential) => Promise<void> | void;
  /** Optional dedicated callback for invented username/password signups. Defaults to `onCredentialCaptured`. */
  onLoginCreated?: (credential: CapturedCredential) => Promise<void> | void;
  /** Optional progress/notification callback (always redacted of captured secrets). */
  onProgress?: (message: string, data?: Record<string, unknown>) => Promise<void> | void;
  /** Optional per-session HTTP/HTTPS/SOCKS5 proxy URL for the broker's browser. */
  proxyUrl?: string;
  /** Optional session-level abort signal; aborting cancels in-flight work and closes the session cleanly. */
  signal?: AbortSignal;
}

export interface SignupDriveOptions {
  /** Natural-language goal for the drive (e.g. "Sign up with Google and create an API key"). */
  goal: string;
  /** Target URL for the first `drive()` call when not already set on `createSignupSession`. Ignored once open. */
  url?: string;
  /** Additional or updated facts merged into the session's facts bag (caller object is never mutated). */
  facts?: Record<string, string>;
  /** Answer to a prior `needs_value` / `low_confidence` pause on the active session. */
  answer?: string;
  /** Maximum drive steps for this call. */
  maxSteps?: number;
  /** Maximum drive duration in seconds for this call. */
  maxSeconds?: number;
  /** Optional per-drive wall-clock timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional per-drive abort signal. */
  signal?: AbortSignal;
}

export type SignupTypeInput =
  | string
  | { text: string; slot?: never }
  | { slot: string; text?: never };
export interface PrepareSignupLoginOptions {
  login_slot?: string;
  password_slot?: string;
  password_length?: number;
}
export interface StoreSignupLoginOptions {
  service: string;
  login_hosts: string[];
  login_slot?: string;
  password_slot?: string;
  signin_url?: string;
  label?: string;
}
export interface SignupManualSummary extends SignupObservationSummary {
  stored?: boolean;
  storage?: string;
  stored_credential?: { reference: string; service: string; label?: string } | null;
  slots?: Record<string, { slot: string; preview: string; length: number }>;
  reference?: string;
  write_id?: string;
  error?: string;
  retry?: string;
}
export interface EmbeddedSignupSession {
  /** Logical service name inferred from `url` or supplied explicitly. */
  readonly service: string;
  /** Active broker session ID once started by the first `drive()`, or `null`. */
  readonly sessionId: string | null;
  /** Latest known page URL, or `null` if no URL has been supplied yet. */
  readonly currentUrl: string | null;
  /** Whether `close()` has been invoked or the session-level `AbortSignal` has aborted. */
  readonly closed: boolean;
  /** Redacted metadata for all credentials captured so far in this session. */
  readonly credentials: readonly CapturedCredentialMetadata[];
  /**
   * Drives the signup flow in the broker's browser. The first call opens a tab
   * at `url`; later calls resume the same tab with `answer` and merged `facts`.
   */
  drive(options: SignupDriveOptions): Promise<SignupResult>;
  /** Manual operations use the session opened by drive(). */
  click(ref: string, options?: { capture?: SignupCapture }): Promise<SignupManualSummary>;
  extract(options?: { capture?: SignupCapture; store?: SignupStore }): Promise<SignupManualSummary>;
  type(ref: string, input: SignupTypeInput): Promise<SignupManualSummary>;
  navigate(url: string): Promise<SignupManualSummary>;
  prepareLogin(options?: PrepareSignupLoginOptions): Promise<SignupManualSummary>;
  storeLogin(options: StoreSignupLoginOptions): Promise<SignupManualSummary>;
  /** A redacted observation summary of the active page. */
  observe(format?: "compact" | "full"): Promise<SignupObservationSummary>;
  /** Idempotently finishes the broker session and closes the connection. */
  close(): Promise<void>;
}

export interface RunSignupOptions {
  /** Target website signup or dashboard URL. */
  url: string;
  /** Natural-language goal for the drive (e.g. "Sign up with Google and create an API key"). */
  goal: string;
  /** Logical service name for metadata (defaults to registrable domain of `url`). */
  service?: string;
  /** Facts bag supplied to Jev for form filling (e.g. `{ email, company, name }`). */
  facts?: Record<string, string>;
  /** Authenticated `SignupSession` (from `connectSignupProfile` / `ensureSignupSession`). */
  session?: SignupSession;
  /** Alternative to `session`: session file path to load from. */
  sessionPath?: string;
  /** In-process callback that receives raw captured credentials. Required. */
  onCredentialCaptured: (credential: CapturedCredential) => Promise<void> | void;
  /** Optional dedicated callback for invented username/password signups. Defaults to `onCredentialCaptured`. */
  onLoginCreated?: (credential: CapturedCredential) => Promise<void> | void;
  /** Optional progress/notification callback (always redacted of captured secrets). */
  onProgress?: (message: string, data?: Record<string, unknown>) => Promise<void> | void;
  /**
   * Optional pause/handoff callback invoked when the drive pauses for input
   * (`needs_value`), an ambiguous/OAuth choice (`low_confidence`), or a human
   * action (`needs_human`). Returning `{ answer }`, `{ facts }`, or
   * `{ resume: true }` resumes the same broker session.
   */
  onHandoff?: SignupHandoffCallback;
  /** Maximum number of handoff-resume cycles allowed per `runSignup` call. Defaults to 10. */
  maxHandoffs?: number;
  /** Optional per-session HTTP/HTTPS/SOCKS5 proxy URL for the broker's browser. */
  proxyUrl?: string;
  /** Maximum drive steps. */
  maxSteps?: number;
  /** Maximum drive duration in seconds. */
  maxSeconds?: number;
  /** Optional overall wall-clock timeout in milliseconds (cancels the run cleanly). */
  timeoutMs?: number;
  /** Optional abort signal to cancel the run cleanly. */
  signal?: AbortSignal;
}

/** The broker connection a signup session drives through. */
export interface SignupOperator {
  invoke(
    name: string,
    args: Record<string, unknown>,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface SignupRunRuntime {
  /** The broker connection for one signup session. Defaults to the machine's one broker. */
  createOperator?: (session: SignupSession) => SignupOperator;
  now?: () => number;
}

/** The machine's one broker for the profile, acting as the signup account. */
function brokerSignupOperator(session: SignupSession): SignupOperator {
  return new OperatorForwarder(
    resolveBrokerSocket(),
    {
      bind: async () => ({
        api_base_url: session.apiBaseUrl,
        saved_at: session.savedAt,
        account_id: session.accountId,
        agent_session_token: session.agentSessionToken,
        machine_token: session.machineToken,
      }),
    },
    { deliverCredentials: true },
  );
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("signup_cancelled"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal === undefined) return;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("signup_cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function isSignupTokenValid(
  apiBaseUrl: string,
  agentSessionToken: string,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${apiBaseUrl}/v1/vault/credentials`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${agentSessionToken}`,
        Accept: "application/json",
      },
    });
    return res.status !== 401 && res.status !== 403;
  } catch {
    // Treat transient network errors like connect's preflight: do not force a
    // full interactive re-login on a transient blip.
    return true;
  }
}

function inferServiceName(url: string, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  try {
    const domain = getDomain(url, { allowPrivateDomains: true });
    if (domain !== null && domain.length > 0) return domain;
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "") || "unknown";
  } catch {
    return "unknown";
  }
}

function signupSessionFromAccount(
  data: SessionData | null,
  registryBaseUrl: string,
): SignupSession | null {
  if (data === null) return null;
  const session: Partial<SignupSession> = {
    apiBaseUrl: data.api_base_url,
    savedAt: data.saved_at,
    registryBaseUrl,
    ...(data.account_id !== undefined ? { accountId: data.account_id } : {}),
    ...(data.agent_session_token !== undefined
      ? { agentSessionToken: data.agent_session_token }
      : {}),
    ...(data.machine_token !== undefined ? { machineToken: data.machine_token } : {}),
    ...(data.consent_operator_inbox_otp !== undefined
      ? { consentOperatorInboxOtp: data.consent_operator_inbox_otp }
      : {}),
  };
  return isCompleteSignupSession(session) ? session : null;
}

async function liveProviders(): Promise<OAuthProviderId[] | null> {
  const profileDir = currentProfileDir();
  const snapshot = await detectProviderSessionsFromProfile(profileDir).catch(() => null);
  if (snapshot === null) return null;
  return await confirmLiveGoogleProviderSnapshot(profileDir, snapshot).catch(() => null);
}

/** Saves the session where the caller asked; the session is returned either way. */
async function persistSignupSession(
  options: Pick<ConnectSignupProfileOptions, "sessionPath" | "onSessionSaved">,
  session: SignupSession,
): Promise<string | undefined> {
  const secrets = [session.agentSessionToken, session.machineToken];
  const errors: string[] = [];
  if (options.sessionPath !== undefined) {
    try {
      await writeSignupSession(options.sessionPath, session);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`session file write failed: ${redactSecrets(message, secrets)}`);
    }
  }
  if (options.onSessionSaved !== undefined) {
    try {
      await options.onSessionSaved(session);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`onSessionSaved callback failed: ${redactSecrets(message, secrets)}`);
    }
  }
  return errors.length > 0 ? errors.join("; ") : undefined;
}

/**
 * Returns a live `SignupSession` for the account the machine's browser profile
 * serves, starting the broker's sign-in ceremony only when needed.
 *
 * The caller's session (`existingSession`, else `sessionPath`) is used when the
 * profile is bound to its account or to none. Otherwise the profile's own
 * account session is adopted. Either is `already_connected` only while its
 * token is accepted and the profile holds a live Google session; anything
 * else runs `connectSignupProfile`.
 */
export async function ensureSignupSession(
  options: EnsureSignupSessionOptions,
  runtime: SignupConnectRuntime = {},
): Promise<SignupConnectResult> {
  if (options.forceRelogin !== true) {
    const registryBaseUrl = (
      options.registryBaseUrl?.trim() || DEFAULT_SIGNUP_REGISTRY_BASE_URL
    ).replace(/\/+$/, "");
    const bound = await (
      runtime.readProfileAccount ?? (() => readBrokerAccountBinding(currentProfileDir()))
    )();
    const own =
      options.existingSession !== undefined
        ? options.existingSession
        : options.sessionPath !== undefined
          ? await readSignupSession(options.sessionPath)
          : null;
    const readAccount =
      runtime.readAccountSession ??
      (async (accountId?: string) => await (await openSessionStorage()).read(accountId));
    const candidate =
      isCompleteSignupSession(own) && (bound === null || bound === own.accountId)
        ? own
        : bound === null
          ? null
          : signupSessionFromAccount(await readAccount(bound), registryBaseUrl);
    if (
      candidate !== null &&
      (await isSignupTokenValid(
        candidate.apiBaseUrl,
        candidate.agentSessionToken,
        runtime.fetchImpl ?? globalThis.fetch,
      ))
    ) {
      const providers = await (runtime.detectProviders ?? liveProviders)();
      if (providers?.includes("google") === true) {
        const sessionSaveError =
          candidate === own ? undefined : await persistSignupSession(options, candidate);
        return {
          status: "already_connected",
          session: candidate,
          providers,
          browserLocation: { kind: "none" },
          ...(sessionSaveError !== undefined ? { sessionSaveError } : {}),
        };
      }
    }
  }
  return await connectSignupProfile(options, runtime);
}

/**
 * Runs Trusty Squire's one-time Google sign-in and install claim in the
 * machine's broker browser (the same ceremony `connect` uses). The broker
 * writes the claimed account session and binds the profile to it; this waits
 * for that session and returns it.
 */
export async function connectSignupProfile(
  options: ConnectSignupProfileOptions,
  runtime: SignupConnectRuntime = {},
): Promise<SignupConnectResult> {
  const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? defaultSleep;
  const apiBaseUrl = (options.apiBaseUrl?.trim() || resolveDefaultSignupApiBaseUrl()).replace(
    /\/+$/,
    "",
  );
  const registryBaseUrl = (
    options.registryBaseUrl?.trim() || DEFAULT_SIGNUP_REGISTRY_BASE_URL
  ).replace(/\/+$/, "");
  const agentIdentity = options.agentIdentity?.trim() || DEFAULT_AGENT_IDENTITY;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? PAIRING_TOKEN_TTL_MS);
  const waitForFinish = options.waitForFinish !== false;
  const requestCeremony =
    runtime.requestCeremony ??
    (async (request: CeremonyRequest) => await requestBrokerCeremony(currentProfileDir(), request));
  const readAccount =
    runtime.readAccountSession ??
    (async (accountId?: string) => await (await openSessionStorage()).read(accountId));

  if (options.signal?.aborted) {
    return {
      status: "cancelled",
      confirmUrl: "",
      browserLocation: { kind: "none" },
      reason: "Sign-in ceremony cancelled before launch.",
    };
  }

  const asn = await (runtime.detectAsn ?? detectAsn)().catch(() => null);
  const machine = await (runtime.issueMachineToken ?? issueMachineToken)(
    apiBaseUrl,
    fetchImpl,
    asn ?? undefined,
  );
  const initiate = await (runtime.installInitiate ?? installInitiate)(
    apiBaseUrl,
    agentIdentity,
    machine.machine_token,
    fetchImpl,
  );
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  const namedTunnel = options.namedTunnel !== undefined ? options.namedTunnel : namedTunnelConfig();
  const view = await requestCeremony({
    action: "start",
    confirmUrl: initiate.confirm_url,
    setupCode: initiate.setup_code,
    apiBase: apiBaseUrl,
    ttlMs: timeoutMs,
    callerHasDisplay: (runtime.hasDisplay ?? hasDisplay)(),
    ...(namedTunnel !== null
      ? { namedTunnel: { hostname: namedTunnel.hostname, port: namedTunnel.port } }
      : {}),
    ...(options.forceRelogin === true ? { forceReloginProviders: ["google"] } : {}),
    finalize: {
      baseSession: {
        api_base_url: apiBaseUrl,
        saved_at: new Date(startedAt).toISOString(),
        machine_token: machine.machine_token,
        ...(options.consentOperatorInboxOtp !== undefined
          ? { consent_operator_inbox_otp: options.consentOperatorInboxOtp }
          : {}),
      },
      applyServerPrefs: options.consentOperatorInboxOtp === undefined,
      agentConfigs: [],
    },
  });
  if (view.state === "unshowable") {
    return {
      status: "unshowable",
      confirmUrl: initiate.confirm_url,
      browserLocation: { kind: "unreachable", reason: view.reason },
      reason: view.reason,
    };
  }
  if (view.state === "none") {
    return {
      status: "expired",
      confirmUrl: initiate.confirm_url,
      browserLocation: { kind: "none" },
      reason: "The browser service opened no sign-in.",
    };
  }
  const browserLocation: SignupBrowserLocation = view.browser_location;
  await options.onSignInOpen?.({
    confirmUrl: initiate.confirm_url,
    setupCode: initiate.setup_code,
    browserLocation,
  });

  // The broker writes the claimed session, so a session saved since this
  // ceremony started is the one it claimed.
  const claimed = async (): Promise<SignupSession | null> => {
    const session = signupSessionFromAccount(await readAccount(), registryBaseUrl);
    return session !== null && Date.parse(session.savedAt) >= startedAt ? session : null;
  };
  let session: SignupSession | null = null;
  while (now() < deadline) {
    if (options.signal?.aborted) {
      return {
        status: "cancelled",
        confirmUrl: initiate.confirm_url,
        browserLocation,
        reason: "Sign-in ceremony cancelled.",
      };
    }
    session = await claimed();
    const live = (await requestCeremony({ action: "get" }).catch(() => null))?.state === "live";
    if (session !== null && (!waitForFinish || !live)) break;
    if (!live) {
      return {
        status: "expired",
        confirmUrl: initiate.confirm_url,
        browserLocation,
        reason: "The sign-in ended before an account was claimed.",
      };
    }
    try {
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())), options.signal);
    } catch {
      if (options.signal?.aborted) continue;
      throw new Error("Sign-in ceremony poll interrupted");
    }
  }
  session ??= await claimed();
  if (session === null) {
    return {
      status: "timed_out",
      confirmUrl: initiate.confirm_url,
      browserLocation,
      reason: "Timed out waiting for the user to complete Google sign-in.",
    };
  }
  const sessionSaveError = await persistSignupSession(options, session);
  const providers = (await (runtime.detectProviders ?? liveProviders)()) ?? [];
  return {
    status: "connected",
    session,
    providers,
    browserLocation,
    ...(sessionSaveError !== undefined ? { sessionSaveError } : {}),
  };
}

function mapDriveStatus(handoff: DriveHandoff): SignupStatus {
  switch (handoff.status) {
    case "complete":
      return "completed";
    case "awaiting_human":
    case "pending_approval":
    case "approval_expired":
    case "card_incomplete":
      return "needs_human";
    case "low_confidence":
      return "low_confidence";
    case "needs_value":
      return handoff.needs_user !== undefined ? "needs_human" : "needs_input";
    case "stuck":
    case "no_progress":
    case "invalid_answer":
      return "stuck";
    case "budget":
      return "budget_exceeded";
    case "jev_unavailable":
    case "evaluate_timeout":
    case "busy":
      return "failed";
  }
}

function isResumableHandoffStatus(status: SignupStatus): status is SignupHandoffStatus {
  return status === "needs_input" || status === "low_confidence" || status === "needs_human";
}

function hasHandoffContinuation(
  response: SignupHandoffResponse | null | undefined,
): response is SignupHandoffResponse {
  if (response === null || response === undefined) return false;
  if (response.resume === false) return false;
  const hasAnswer = typeof response.answer === "string" && response.answer.trim().length > 0;
  const hasFacts = response.facts !== undefined && Object.keys(response.facts).length > 0;
  return response.resume === true || hasAnswer || hasFacts;
}

async function awaitWithSignal<T>(
  operation: () => Promise<T> | T,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("signup_cancelled");
  }
  const promise = Promise.resolve().then(operation);
  if (signal === undefined) {
    return await promise;
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error("signup_cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function validateSignupUrl(rawUrl: string | undefined, caller: string): string {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new SignupConfigError("invalid_url", `${caller} requires a valid http(s) url.`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new SignupConfigError("invalid_url", `${caller} requires a valid http(s) url.`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new SignupConfigError("invalid_url", `${caller} url must use http: or https:.`);
  }
  return rawUrl;
}

function toSafeObservationSummary(
  observation: Observation | undefined,
  capturedSecrets: Iterable<string>,
): SignupObservationSummary | undefined {
  if (observation === undefined) return undefined;
  const summary: SignupObservationSummary = {
    url: observation.url,
    ...(observation.safe_table !== undefined ? { safe_table: observation.safe_table } : {}),
    ...(observation.stage !== undefined ? { stage: observation.stage } : {}),
    ...(observation.semantic !== undefined ? { semantic: observation.semantic } : {}),
    ...(observation.oauth !== undefined ? { oauth: observation.oauth } : {}),
    ...(observation.needs_user !== undefined ? { needs_user: observation.needs_user } : {}),
    ...(observation.native_dialog_notices !== undefined
      ? { native_dialog_notices: observation.native_dialog_notices }
      : {}),
    ...(observation.navigated !== undefined ? { navigated: observation.navigated } : {}),
  };
  return redactUnknownSecrets(summary, capturedSecrets);
}

function composeAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
  timeoutMs: number | undefined,
): { signal: AbortSignal | undefined; dispose: () => void } {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0 && timeoutMs === undefined) {
    return { signal: undefined, dispose: () => undefined };
  }
  if (active.length === 1 && timeoutMs === undefined) {
    return { signal: active[0], dispose: () => undefined };
  }
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const dispose = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  };

  for (const parent of active) {
    if (parent.aborted) {
      controller.abort(parent.reason ?? new Error("signup_cancelled"));
      return { signal: controller.signal, dispose };
    }
  }

  if (timeoutMs !== undefined) {
    timer = setTimeout(
      () => {
        dispose();
        controller.abort(new Error(`Embedded signup timed out after ${timeoutMs}ms`));
      },
      Math.max(1, timeoutMs),
    );
  }

  for (const parent of active) {
    const onAbort = () => {
      dispose();
      controller.abort(parent.reason ?? new Error("signup_cancelled"));
    };
    parent.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => parent.removeEventListener("abort", onAbort));
  }

  return { signal: controller.signal, dispose };
}

interface InternalSignupSession {
  handle: EmbeddedSignupSession;
  redactText: (text: string) => string;
  redactValue: <T>(value: T) => T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A broker drive result as the kit reads it. */
type BrokerDriveResult = DriveHandoff & { delivered_credentials?: DeliveredCredential[] };

function extractionDeliveries(reply: unknown, fallbackUrl: string): DeliveredCredential[] {
  if (!isRecord(reply)) return [];
  if (Array.isArray(reply.delivered_credentials)) return reply.delivered_credentials;
  if (!isRecord(reply.credentials)) return [];
  const fields = Object.fromEntries(
    Object.entries(reply.credentials).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
    ),
  );
  if (Object.keys(fields).length === 0) return [];
  return [
    { kind: "api_key", url: typeof reply.url === "string" ? reply.url : fallbackUrl, fields },
  ];
}

function isDriveResult(value: unknown): value is BrokerDriveResult {
  return isRecord(value) && typeof value.status === "string" && Array.isArray(value.trajectory);
}

function isObservation(value: unknown): value is Observation {
  return isRecord(value) && typeof value.url === "string";
}

async function createSignupSessionInternal(
  options: CreateSignupSessionOptions,
  runtime: SignupRunRuntime = {},
  callerName = "createSignupSession",
): Promise<InternalSignupSession> {
  if (typeof options.onCredentialCaptured !== "function") {
    throw new SignupConfigError(
      "callback_required",
      `${callerName} requires an onCredentialCaptured callback to receive captured credentials in-process.`,
    );
  }
  const initialUrl =
    options.url !== undefined ? validateSignupUrl(options.url, callerName) : undefined;

  let signupSession: SignupSession | null = options.session ?? null;
  if (signupSession === null && options.sessionPath !== undefined) {
    signupSession = await readSignupSession(options.sessionPath);
  }
  if (!isCompleteSignupSession(signupSession)) {
    throw new SignupConfigError(
      "session_required",
      `${callerName} requires a complete SignupSession (pass \`session\` or a \`sessionPath\` populated by \`ensureSignupSession\`).`,
    );
  }

  const now = runtime.now ?? Date.now;
  let service =
    initialUrl !== undefined
      ? inferServiceName(initialUrl, options.service)
      : options.service?.trim() || "unknown";
  const operator = (runtime.createOperator ?? brokerSignupOperator)(signupSession);

  const capturedSecrets = new Set<string>();
  const deliveredSignatures = new Set<string>();
  const capturedMetadata: CapturedCredentialMetadata[] = [];
  let currentFacts: Record<string, string> | undefined =
    options.facts !== undefined ? { ...options.facts } : undefined;
  let callbackFailure: string | null = null;
  let sessionId: string | undefined;
  let lastKnownUrl: string | null = initialUrl ?? null;
  let inFlight = false;
  let closed = false;
  let abortedBySessionSignal = false;
  let closePromise: Promise<void> | null = null;

  const sessionAbortController = new AbortController();
  const redactError = (err: unknown): Error =>
    new Error(redactSecrets(err instanceof Error ? err.message : String(err), capturedSecrets));

  const onSessionAbort = () => {
    abortedBySessionSignal = true;
    const reason = options.signal?.reason ?? new Error("signup_cancelled");
    if (!sessionAbortController.signal.aborted) {
      sessionAbortController.abort(reason);
    }
    void close();
  };

  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closed = true;
    options.signal?.removeEventListener("abort", onSessionAbort);
    if (!sessionAbortController.signal.aborted) {
      sessionAbortController.abort(
        options.signal?.aborted
          ? (options.signal.reason ?? new Error("signup_cancelled"))
          : new Error("signup_session_closed"),
      );
    }
    const activeSessionId = sessionId;
    sessionId = undefined;
    closePromise = (async () => {
      if (activeSessionId !== undefined) {
        await operator
          .invoke("operate_finish", { session_id: activeSessionId, outcome: "none" })
          .catch(() => undefined);
      }
      await operator.close().catch(() => undefined);
    })();
    return closePromise;
  };

  if (options.signal?.aborted) {
    abortedBySessionSignal = true;
    sessionAbortController.abort(options.signal.reason ?? new Error("signup_cancelled"));
  } else {
    options.signal?.addEventListener("abort", onSessionAbort, { once: true });
  }

  const deliverCredential = async (input: DeliveredCredential): Promise<boolean> => {
    for (const value of Object.values(input.fields)) {
      if (value.trim().length > 0) capturedSecrets.add(value);
    }
    const fieldNames = Object.keys(input.fields);
    if (fieldNames.length === 0) return false;
    const signature = JSON.stringify([
      input.kind,
      fieldNames
        .slice()
        .sort()
        .map((key) => [key, input.fields[key]]),
    ]);
    if (deliveredSignatures.has(signature)) return true;
    const domain = getDomain(input.url, { allowPrivateDomains: true });
    const observedHosts = domain !== null ? [`*.${domain}`] : [];
    const source = input.kind === "login" ? "invented_login" : "extract";
    const credential: CapturedCredential = {
      kind: input.kind,
      service,
      url: input.url,
      fields: { ...input.fields },
      fieldNames,
      source,
      observedHosts,
      capturedAt: new Date(now()).toISOString(),
    };
    const callback =
      input.kind === "login" && options.onLoginCreated !== undefined
        ? options.onLoginCreated
        : options.onCredentialCaptured;
    try {
      await callback(credential);
      callbackFailure = null;
    } catch (err) {
      callbackFailure = redactSecrets(err instanceof Error ? err.message : String(err), [
        ...capturedSecrets,
      ]);
      return false;
    }
    deliveredSignatures.add(signature);
    capturedMetadata.push({
      kind: input.kind,
      service,
      url: input.url,
      captured: true,
      fieldNames,
      source,
      observedHosts,
    });
    return true;
  };

  const notifyUser: BrokerNotifier | undefined =
    options.onProgress === undefined
      ? undefined
      : async (message, data) => {
          await options.onProgress!(
            redactSecrets(message, capturedSecrets),
            data === undefined ? undefined : redactUnknownSecrets(data, capturedSecrets),
          );
        };

  const drive = async (driveOptions: SignupDriveOptions): Promise<SignupResult> => {
    const goal = driveOptions.goal?.trim() ?? "";
    if (goal.length === 0) {
      throw new SignupConfigError("goal_required", `${callerName} requires a non-empty goal.`);
    }
    if (closed && !abortedBySessionSignal) {
      throw new SignupConfigError(
        "session_closed",
        "Embedded signup session has already been closed.",
      );
    }
    if (inFlight) {
      throw new SignupConfigError(
        "session_busy",
        "Embedded signup session already has an active operation in flight.",
      );
    }

    let startUrl: string | undefined;
    if (sessionId === undefined) {
      const candidateUrl = driveOptions.url ?? initialUrl;
      startUrl = validateSignupUrl(candidateUrl, callerName);
      if (initialUrl === undefined || driveOptions.url !== undefined) {
        service = inferServiceName(startUrl, options.service);
      }
      lastKnownUrl = startUrl;
    }

    const driveStartedAt = now();
    const composed = composeAbortSignals(
      [sessionAbortController.signal, driveOptions.signal],
      driveOptions.timeoutMs,
    );
    const effectiveSignal = composed.signal;
    inFlight = true;
    try {
      if (effectiveSignal?.aborted) {
        if (abortedBySessionSignal) await close();
        return redactUnknownSecrets(
          {
            status: "cancelled",
            service,
            url: lastKnownUrl ?? startUrl ?? "",
            captured: capturedMetadata.length > 0,
            credentials: [...capturedMetadata],
            steps: 0,
            seconds: (now() - driveStartedAt) / 1000,
            jevCalls: 0,
            reason: "Embedded signup cancelled before the drive started.",
            trajectory: [],
          },
          capturedSecrets,
        );
      }

      if (driveOptions.facts !== undefined) {
        currentFacts = { ...currentFacts, ...driveOptions.facts };
      }
      const maxSeconds =
        driveOptions.maxSeconds !== undefined
          ? driveOptions.maxSeconds
          : driveOptions.timeoutMs !== undefined
            ? Math.max(1, Math.ceil(driveOptions.timeoutMs / 1000))
            : undefined;
      const nextAnswer =
        typeof driveOptions.answer === "string" && driveOptions.answer.trim().length > 0
          ? driveOptions.answer
          : undefined;

      // A proxied session opens first; the drive then resumes that session.
      if (sessionId === undefined && options.proxyUrl !== undefined) {
        const started = await operator.invoke(
          "operate_start",
          { service_url: startUrl!, proxy: options.proxyUrl },
          randomUUID(),
          effectiveSignal,
        );
        if (isRecord(started) && typeof started.session_id === "string" && !closed) {
          sessionId = started.session_id;
        }
      }
      const driveArgs: Record<string, unknown> = {
        ...(sessionId === undefined ? { url: startUrl } : { session_id: sessionId }),
        goal,
        ...(currentFacts !== undefined ? { facts: { ...currentFacts } } : {}),
        ...(nextAnswer !== undefined ? { answer: nextAnswer } : {}),
        ...(driveOptions.maxSteps !== undefined ? { max_steps: driveOptions.maxSteps } : {}),
        ...(maxSeconds !== undefined ? { max_seconds: maxSeconds } : {}),
      };
      const raw = await operator.invoke(
        "operate_drive",
        driveArgs,
        randomUUID(),
        effectiveSignal,
        notifyUser,
      );
      if (!isDriveResult(raw)) throw new Error("The broker returned no drive result.");
      const handoff = raw;
      if (sessionId === undefined && handoff.session_id !== undefined) {
        if (closed || sessionAbortController.signal.aborted) {
          await operator
            .invoke("operate_finish", { session_id: handoff.session_id, outcome: "none" })
            .catch(() => undefined);
        } else {
          sessionId = handoff.session_id;
        }
      }

      let apiKeyDelivered = false;
      for (const delivered of handoff.delivered_credentials ?? []) {
        if ((await deliverCredential(delivered)) && delivered.kind === "api_key") {
          apiKeyDelivered = true;
        }
      }

      const cancelledAfterDrive = closed || effectiveSignal?.aborted === true;
      if (closed || abortedBySessionSignal) await close();
      const currentUrl = handoff.observation?.url ?? lastKnownUrl ?? startUrl ?? "";
      lastKnownUrl = currentUrl;

      // A completed drive's Copy source, read once when the drive stored nothing.
      if (
        handoff.status === "complete" &&
        !cancelledAfterDrive &&
        !apiKeyDelivered &&
        sessionId !== undefined
      ) {
        const extracted = await operator
          .invoke("operate_extract", { session_id: sessionId })
          .catch(() => null);
        for (const item of extractionDeliveries(extracted, currentUrl))
          await deliverCredential(item);
      }

      const safeObservation = toSafeObservationSummary(handoff.observation, capturedSecrets);
      const mappedStatus: SignupStatus = cancelledAfterDrive
        ? "cancelled"
        : callbackFailure !== null
          ? "failed"
          : mapDriveStatus(handoff);
      const rawResult: SignupResult = {
        status: mappedStatus,
        service,
        url: currentUrl,
        captured: capturedMetadata.length > 0,
        credentials: [...capturedMetadata],
        steps: handoff.steps,
        seconds: handoff.seconds,
        jevCalls: handoff.jev_calls,
        driveStatus: handoff.status,
        ...(handoff.done !== undefined ? { done: handoff.done } : {}),
        ...(handoff.remaining !== undefined ? { remaining: handoff.remaining } : {}),
        ...(cancelledAfterDrive
          ? {
              reason: redactSecrets(
                effectiveSignal?.reason instanceof Error &&
                  effectiveSignal.reason.message.length > 0
                  ? effectiveSignal.reason.message
                  : typeof effectiveSignal?.reason === "string" &&
                      effectiveSignal.reason.trim().length > 0
                    ? effectiveSignal.reason
                    : "Embedded signup cancelled.",
                capturedSecrets,
              ),
            }
          : callbackFailure !== null
            ? { reason: `onCredentialCaptured callback failed: ${callbackFailure}` }
            : handoff.reason !== undefined
              ? { reason: handoff.reason }
              : {}),
        ...(handoff.message !== undefined ? { message: handoff.message } : {}),
        ...(handoff.question !== undefined ? { question: handoff.question } : {}),
        ...(handoff.options !== undefined ? { options: handoff.options } : {}),
        ...(handoff.probabilities !== undefined ? { probabilities: handoff.probabilities } : {}),
        ...(handoff.field !== undefined ? { field: handoff.field } : {}),
        ...(handoff.needs_user !== undefined ? { needsUser: handoff.needs_user } : {}),
        ...(handoff.oauth !== undefined ? { oauth: handoff.oauth } : {}),
        ...(safeObservation !== undefined ? { observation: safeObservation } : {}),
        trajectory: handoff.trajectory,
      };
      return redactUnknownSecrets(rawResult, capturedSecrets);
    } catch (err) {
      if (abortedBySessionSignal || closed) await close();
      const aborted = effectiveSignal?.aborted === true;
      return redactUnknownSecrets(
        {
          status: aborted ? "cancelled" : "failed",
          service,
          url: lastKnownUrl ?? startUrl ?? "",
          captured: capturedMetadata.length > 0,
          credentials: [...capturedMetadata],
          steps: 0,
          seconds: (now() - driveStartedAt) / 1000,
          jevCalls: 0,
          reason: redactSecrets(err instanceof Error ? err.message : String(err), capturedSecrets),
          trajectory: [],
        },
        capturedSecrets,
      );
    } finally {
      inFlight = false;
      composed.dispose();
    }
  };

  /** One operator verb on the live session that answers with an observation. */
  const pageCommand = async (
    verb: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<SignupManualSummary> => {
    if (closed) {
      throw new SignupConfigError(
        "session_closed",
        "Embedded signup session has already been closed.",
      );
    }
    if (inFlight) {
      throw new SignupConfigError(
        "session_busy",
        "Embedded signup session already has an active operation in flight.",
      );
    }
    if (sessionId === undefined) {
      throw new SignupConfigError(
        "session_not_started",
        `Cannot ${verb} before the embedded signup session has been started with drive().`,
      );
    }
    inFlight = true;
    try {
      const result = await operator.invoke(name, { ...args, session_id: sessionId });
      const record = isRecord(result) ? result : {};
      const deliveries: DeliveredCredential[] =
        name === "operate_extract"
          ? extractionDeliveries(result, lastKnownUrl ?? "")
          : Array.isArray(record.delivered_credentials)
            ? record.delivered_credentials
            : [];
      for (const item of deliveries) {
        for (const value of Object.values(item.fields)) if (value) capturedSecrets.add(value);
      }
      let deliveryError: string | null = null;
      for (const item of deliveries) {
        if (!(await deliverCredential(item)))
          deliveryError ??= callbackFailure ?? "Credential delivery failed";
      }
      if (deliveryError !== null) throw new Error(deliveryError);
      const observation =
        isRecord(result) && isObservation(result.observation)
          ? result.observation
          : isObservation(result)
            ? result
            : undefined;
      if (observation !== undefined) lastKnownUrl = observation.url;
      const metadata = Object.fromEntries(
        [
          "stored",
          "storage",
          "stored_credential",
          "reference",
          "write_id",
          "error",
          "retry",
          "slots",
          "needs_user",
        ]
          .filter((key) => record[key] !== undefined)
          .map((key) => [key, record[key]]),
      );
      return redactUnknownSecrets(
        {
          ...(toSafeObservationSummary(observation, capturedSecrets) ?? {
            url: lastKnownUrl ?? "",
          }),
          ...metadata,
        },
        capturedSecrets,
      );
    } catch (err) {
      throw redactError(err);
    } finally {
      inFlight = false;
    }
  };

  const click = async (
    ref: string,
    options?: { capture?: SignupCapture },
  ): Promise<SignupManualSummary> => {
    const targetRef = ref?.trim() ?? "";
    if (targetRef.length === 0) {
      throw new SignupConfigError("invalid_target", "click requires a non-empty ref.");
    }
    return await pageCommand("click", "operate_click", {
      ref: targetRef,
      ...(options?.capture ? { capture: options.capture } : {}),
    });
  };

  const observeActive = async (
    format: "compact" | "full" = "compact",
  ): Promise<SignupObservationSummary> =>
    await pageCommand("observe", "operate_observe", { format });

  const handle: EmbeddedSignupSession = {
    get service() {
      return service;
    },
    get sessionId() {
      return sessionId ?? null;
    },
    get currentUrl() {
      return lastKnownUrl === null ? null : redactSecrets(lastKnownUrl, capturedSecrets);
    },
    get closed() {
      return closed;
    },
    get credentials() {
      return redactUnknownSecrets([...capturedMetadata], capturedSecrets);
    },
    drive,
    click,
    extract: (opts = {}) =>
      pageCommand(
        "extract",
        "operate_extract",
        opts.capture ? { capture: opts.capture } : opts.store ? { store: opts.store } : {},
      ),
    type: (ref, input) =>
      pageCommand("type", "operate_type", {
        ref,
        ...(typeof input === "string" ? { text: input } : input),
      }),
    navigate: (url) => pageCommand("navigate", "operate_navigate", { url }),
    prepareLogin: (opts) =>
      pageCommand("prepareLogin", "operate_login", { ...opts, action: "prepare_signup" }),
    storeLogin: (opts) =>
      pageCommand("storeLogin", "operate_login", { ...opts, action: "store_signup" }),
    observe: observeActive,
    close,
  };

  return {
    handle,
    redactText: (text: string) => redactSecrets(text, capturedSecrets),
    redactValue: <T>(value: T) => redactUnknownSecrets(value, capturedSecrets),
  };
}

/**
 * Opens a stateful embedded signup session in the machine's broker browser.
 *
 * The broker session stays open across `drive()` calls (for `needs_value`,
 * `low_confidence`, `budget`, etc.), supports `click(ref)` / `observe()` on the
 * live page, delivers captured credentials in-process to `onCredentialCaptured`
 * (never the hosted vault), and finishes idempotently in `close()` or on the
 * session `AbortSignal`.
 */
export async function createSignupSession(
  options: CreateSignupSessionOptions,
  runtime: SignupRunRuntime = {},
): Promise<EmbeddedSignupSession> {
  return (await createSignupSessionInternal(options, runtime, "createSignupSession")).handle;
}

export async function runSignup(
  options: RunSignupOptions,
  runtime: SignupRunRuntime = {},
): Promise<SignupResult> {
  if (typeof options.onCredentialCaptured !== "function") {
    throw new SignupConfigError(
      "callback_required",
      "runSignup requires an onCredentialCaptured callback to receive captured credentials in-process.",
    );
  }
  const goal = options.goal?.trim() ?? "";
  if (goal.length === 0) {
    throw new SignupConfigError("goal_required", "runSignup requires a non-empty goal.");
  }
  validateSignupUrl(options.url, "runSignup");

  const now = runtime.now ?? Date.now;
  const startedAt = now();
  const composed = composeAbortSignals([options.signal], options.timeoutMs);
  const effectiveSignal = composed.signal;

  let internal: InternalSignupSession;
  try {
    internal = await createSignupSessionInternal(
      {
        url: options.url,
        ...(options.service !== undefined ? { service: options.service } : {}),
        ...(options.facts !== undefined ? { facts: options.facts } : {}),
        ...(options.session !== undefined ? { session: options.session } : {}),
        ...(options.sessionPath !== undefined ? { sessionPath: options.sessionPath } : {}),
        onCredentialCaptured: options.onCredentialCaptured,
        ...(options.onLoginCreated !== undefined ? { onLoginCreated: options.onLoginCreated } : {}),
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
        ...(options.proxyUrl !== undefined ? { proxyUrl: options.proxyUrl } : {}),
        ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
      },
      runtime,
      "runSignup",
    );
  } catch (err) {
    composed.dispose();
    throw err;
  }

  const signupSession = internal.handle;
  const maxSeconds =
    options.maxSeconds !== undefined
      ? options.maxSeconds
      : options.timeoutMs !== undefined
        ? Math.max(1, Math.ceil(options.timeoutMs / 1000))
        : undefined;
  const maxHandoffs =
    options.maxHandoffs !== undefined
      ? Math.max(0, Math.floor(options.maxHandoffs))
      : DEFAULT_MAX_SIGNUP_HANDOFFS;

  let totalSteps = 0;
  let totalDriveSeconds = 0;
  let lastJevCalls = 0;
  let lastTrajectory: DriveTrajectoryStep[] = [];
  let lastKnownUrl = options.url;

  try {
    const driveStartedAt = now();
    let handoffResumes = 0;
    let budgetExceededReason: string | null = null;
    let nextDriveOptions: SignupDriveOptions = {
      goal,
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(maxSeconds !== undefined ? { maxSeconds } : {}),
    };

    let result: SignupResult;
    while (true) {
      result = await signupSession.drive(nextDriveOptions);

      totalSteps += result.steps;
      totalDriveSeconds += result.seconds;
      lastJevCalls = Math.max(lastJevCalls, result.jevCalls);
      lastTrajectory = result.trajectory;
      lastKnownUrl = result.url;

      if (
        options.onHandoff === undefined ||
        result.status === "failed" ||
        result.status === "cancelled" ||
        !isResumableHandoffStatus(result.status) ||
        signupSession.sessionId === null
      ) {
        break;
      }

      if (effectiveSignal?.aborted) {
        throw effectiveSignal.reason ?? new Error("signup_cancelled");
      }

      if (handoffResumes >= maxHandoffs) {
        budgetExceededReason = `Exceeded maximum handoff resume limit (${maxHandoffs}) without completing signup.`;
        break;
      }

      const remainingSteps =
        options.maxSteps !== undefined ? options.maxSteps - totalSteps : undefined;
      if (remainingSteps !== undefined && remainingSteps <= 0) {
        budgetExceededReason = `Exceeded maxSteps budget (${options.maxSteps}) across signup handoff resumes.`;
        break;
      }

      const spentSecondsBeforeHandoff = Math.max(
        (now() - driveStartedAt) / 1000,
        totalDriveSeconds,
      );
      if (maxSeconds !== undefined && maxSeconds - spentSecondsBeforeHandoff <= 0) {
        budgetExceededReason = `Exceeded maxSeconds budget (${maxSeconds}s) across signup handoff resumes.`;
        break;
      }

      const handoffEvent: SignupHandoffEvent = internal.redactValue({
        status: result.status,
        driveStatus: result.driveStatus ?? "needs_value",
        url: lastKnownUrl,
        attempt: handoffResumes + 1,
        ...(result.question !== undefined ? { question: result.question } : {}),
        ...(result.options !== undefined ? { options: result.options } : {}),
        ...(result.probabilities !== undefined ? { probabilities: result.probabilities } : {}),
        ...(result.field !== undefined ? { field: result.field } : {}),
        ...(result.needsUser !== undefined ? { needsUser: result.needsUser } : {}),
        ...(result.oauth !== undefined ? { oauth: result.oauth } : {}),
        ...(result.observation !== undefined ? { observation: result.observation } : {}),
        ...(result.message !== undefined ? { message: result.message } : {}),
        ...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });

      let continuation: SignupHandoffResponse | null | undefined;
      try {
        continuation = await awaitWithSignal(
          () => options.onHandoff!(handoffEvent),
          effectiveSignal,
        );
      } catch (err) {
        if (effectiveSignal?.aborted) {
          throw err;
        }
        const rawMessage = err instanceof Error ? err.message : String(err);
        throw new Error(`onHandoff callback failed: ${rawMessage}`);
      }

      if (!hasHandoffContinuation(continuation)) {
        break;
      }

      if (effectiveSignal?.aborted) {
        throw effectiveSignal.reason ?? new Error("signup_cancelled");
      }

      const spentSecondsAfterHandoff = Math.max((now() - driveStartedAt) / 1000, totalDriveSeconds);
      const remainingSeconds =
        maxSeconds !== undefined ? maxSeconds - spentSecondsAfterHandoff : undefined;
      if (remainingSeconds !== undefined && remainingSeconds <= 0) {
        budgetExceededReason = `Exceeded maxSeconds budget (${maxSeconds}s) across signup handoff resumes.`;
        break;
      }

      handoffResumes += 1;
      const nextAnswer =
        typeof continuation.answer === "string" && continuation.answer.trim().length > 0
          ? continuation.answer
          : undefined;

      nextDriveOptions = {
        goal,
        ...(continuation.facts !== undefined ? { facts: continuation.facts } : {}),
        ...(nextAnswer !== undefined ? { answer: nextAnswer } : {}),
        ...(remainingSteps !== undefined ? { maxSteps: remainingSteps } : {}),
        ...(remainingSeconds !== undefined ? { maxSeconds: remainingSeconds } : {}),
      };
    }

    const aggregated: SignupResult = {
      ...result,
      status: budgetExceededReason !== null ? "budget_exceeded" : result.status,
      steps: totalSteps,
      seconds: totalDriveSeconds,
      jevCalls: lastJevCalls,
      trajectory: lastTrajectory,
      ...(budgetExceededReason !== null ? { reason: budgetExceededReason } : {}),
    };

    return internal.redactValue(aggregated);
  } catch (err) {
    const elapsedSeconds = (now() - startedAt) / 1000;
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = internal.redactText(rawReason);
    const aborted = effectiveSignal?.aborted === true;
    const creds = [...signupSession.credentials];
    return internal.redactValue({
      status: aborted ? "cancelled" : "failed",
      service: signupSession.service,
      url: lastKnownUrl,
      captured: creds.length > 0,
      credentials: creds,
      steps: totalSteps,
      seconds: elapsedSeconds,
      jevCalls: lastJevCalls,
      reason,
      trajectory: lastTrajectory,
    });
  } finally {
    await signupSession.close();
    composed.dispose();
  }
}
