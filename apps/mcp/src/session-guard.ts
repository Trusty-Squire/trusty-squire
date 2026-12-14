// Resolve the current machine session for unpinned callers. Explicit account
// selections and named profile bindings instead read their own account entry.

import {
  AccountSessionMissingError,
  openSessionStorage,
  type SessionData,
  type SessionStore,
} from "./session.js";
import { VERSION } from "./version.js";
import { resolveProfileAccountId, resolveProfileFromEnv } from "./profile-env.js";
import { AsyncLocalStorage } from "node:async_hooks";

export interface SessionStateProblem {
  code: "account_session_missing" | "invalid_profile" | "profile_unbound";
  message: string;
}

export interface SessionGuardReport {
  /** Non-null means the read cannot be trusted; surface it as a tool error. */
  problem: SessionStateProblem | null;
}

export interface SessionGuard {
  /** Read the session selected for this call. */
  bind(): Promise<SessionData | null>;
  /** Per-tool-call check; never throws. */
  inspect(): Promise<SessionGuardReport>;
  /** The explicit binding or the account returned by the latest read. */
  boundAccountId(): string | null;
}

// Account identity for tool handlers, scoped to the individual call.
let servingAccount: string | null = null;
const callAccount = new AsyncLocalStorage<string | null>();
const callSession = new AsyncLocalStorage<SessionData | null>();

export function withCallSession<T>(session: SessionData | null, work: () => T): T {
  return callSession.run(session, work);
}

export function currentCallSession(): SessionData | null | undefined {
  return callSession.getStore();
}

export async function withServingAccountId<T>(
  id: string | null,
  work: () => Promise<T>,
): Promise<T> {
  return await callAccount.run(id, work);
}

export function setServingAccountId(accountId: string | null): void {
  servingAccount = accountId;
}

export function servingAccountId(): string | undefined {
  const scoped = callAccount.getStore();
  if (scoped !== undefined) return scoped ?? undefined;
  if (servingAccount !== null) return servingAccount;
  return accountFromEnv();
}

function accountFromEnv(): string | undefined {
  const id = (process.env.TRUSTY_SQUIRE_ACCOUNT_ID ?? "").trim();
  return id.length > 0 ? id : undefined;
}

function problemFrom(err: unknown): SessionStateProblem {
  const code =
    err !== null && typeof err === "object" && "code" in err && err.code === "invalid_profile"
      ? "invalid_profile"
      : "profile_unbound";
  return { code, message: err instanceof Error ? err.message : String(err) };
}

export function createSessionGuard(
  options: {
    openStorage?: () => Promise<SessionStore>;
    self?: { pid: number; version: string };
    accountId?: string | undefined;
    /**
     * Named profile whose bound account this guard serves. `null` opts out of
     * TRUSTY_SQUIRE_PROFILE (the shared broker serves every profile). When
     * omitted, TRUSTY_SQUIRE_PROFILE applies. A pinned account id (option or
     * TRUSTY_SQUIRE_ACCOUNT_ID) always wins over either.
     */
    profile?: string | null;
    profilesRootDir?: string;
  } = {},
): SessionGuard {
  const openStorage = options.openStorage ?? (async () => await openSessionStorage());
  const self = options.self ?? { pid: process.pid, version: VERSION };
  const configured = "accountId" in options ? options.accountId : accountFromEnv();
  let bound: string | null = configured ?? null;
  // A profile pin is resolved to its account lazily (it touches disk), but the
  // slug is checked here so a bad value is reported before any read.
  let profile: string | undefined;
  let profileError: unknown;
  try {
    if (configured !== undefined || options.profile === null) {
      profile = undefined;
    } else if (options.profile !== undefined) {
      profile = resolveProfileFromEnv({ TRUSTY_SQUIRE_PROFILE: options.profile });
    } else {
      profile = resolveProfileFromEnv();
    }
  } catch (err) {
    profileError = err;
  }
  const pinned = profile !== undefined || profileError !== undefined;
  // Only an account this server has actually served can go missing. Before
  // that, a read that comes back empty is "not installed yet" — the install
  // ceremony can still publish while this server is already running — and the
  // existing unauthenticated path owns that message. A profile-pinned guard has
  // no "not installed yet" state: the profile already names its account.
  let served = false;

  const selectedAccountId = async (): Promise<string | undefined> => {
    if (profileError !== undefined) throw profileError;
    return profile === undefined
      ? configured
      : await resolveProfileAccountId(
          profile,
          options.profilesRootDir !== undefined ? { profilesRootDir: options.profilesRootDir } : {},
        );
  };

  return {
    async bind(): Promise<SessionData | null> {
      const accountId = await selectedAccountId();
      const storage = await openStorage();
      const data = await storage.read(accountId);
      bound = accountId ?? data?.account_id ?? null;
      served ||= data?.agent_session_token !== undefined && data.account_id !== undefined;
      return data;
    },

    async inspect(): Promise<SessionGuardReport> {
      if (!pinned && (configured === undefined || !served)) return { problem: null };
      let accountId: string | undefined;
      try {
        accountId = await selectedAccountId();
      } catch (err) {
        return { problem: problemFrom(err) };
      }
      if (accountId === undefined) return { problem: null };
      let storage: SessionStore;
      let data: SessionData | null;
      try {
        storage = await openStorage();
        data = await storage.read(accountId);
      } catch {
        // A transient read failure is not evidence the account is gone. Stay
        // quiet and let the existing unauthenticated path report it.
        return { problem: null };
      }
      if (data !== null) return { problem: null };
      const available = await storage.listAccounts().catch(() => []);
      const error = new AccountSessionMissingError(accountId, available, self);
      return { problem: { code: error.code, message: error.message } };
    },

    boundAccountId: () => bound,
  };
}
