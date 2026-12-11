import type { CeremonyGate } from "../../broker/ceremony-gate.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import type { VaultEntrySummary } from "../../repl/broker-bridge.js";
import {
  LocalVaultFetchPolicy,
  hostAllowedByCredential,
  type VaultFetchPolicyConfig,
  type VaultFetchRouteRule,
} from "../fetch-policy.js";
import {
  assertSafeCliArg,
  execFileCommandRunner,
  type CommandRunResult,
  type CommandRunner,
  type VaultProvider,
  type VaultRevealApprover,
  type VaultUnlockPromptHook,
  type VaultUnlockResult,
} from "../types.js";
import { UnlockCoordinator } from "../unlock.js";

export interface BitwardenProviderOptions {
  readonly runner?: CommandRunner;
  readonly bwBin?: string;
  readonly defaultAccount?: string;
  /**
   * Optional per-account isolated `BITWARDENCLI_APPDATA_DIR` map (matched
   * case-insensitively by account email/selector). When configured for an
   * explicit account, every `bw` subprocess is pinned to that account's
   * isolated profile directory.
   */
  readonly accountAppDataDirs?: Readonly<Record<string, string>>;
  readonly unlockCoordinator?: UnlockCoordinator;
  readonly unlockTtlMs?: number;
  readonly onUnlockPrompt?: VaultUnlockPromptHook;
  readonly revealApprover?: VaultRevealApprover;
  readonly fetchPolicy?: LocalVaultFetchPolicy;
  readonly fetchPolicyConfig?: VaultFetchPolicyConfig;
  readonly ceremonyGate?: CeremonyGate;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

interface BwStatusRecord {
  readonly status?: "unauthenticated" | "locked" | "unlocked";
  readonly userEmail?: string;
}

interface BwItemUri {
  readonly uri?: string;
  /** Bitwarden URI match detection policy: 0=BaseDomain, 1=Host, 2=StartsWith, 3=Exact, 4=RegExp, 5=Never. */
  readonly match?: number | null;
}

interface BwItemField {
  readonly name?: string;
  readonly value?: string;
  readonly type?: number; // 0 = text, 1 = hidden
}

interface BwItemRecord {
  readonly id: string;
  readonly name?: string;
  readonly type?: number; // 1 = login, 2 = secure note, 3 = card, 4 = identity
  readonly login?: {
    readonly username?: string;
    readonly password?: string;
    readonly uris?: readonly BwItemUri[];
  };
  readonly fields?: readonly BwItemField[];
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseBitwardenRef(credentialId: string): { item: string; field?: string } {
  const trimmed = assertSafeCliArg("credentialId", credentialId);
  if (trimmed.toLowerCase().startsWith("bw://")) {
    const rest = trimmed.slice("bw://".length);
    const parts = rest.split("/").filter((s) => s.length > 0).map(safeDecode);
    if (parts.length === 0) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid Bitwarden reference "${credentialId}": expected bw://<item>[/<field>]`,
      );
    }
    const item = assertSafeCliArg("item", parts[0]!);
    if (parts.length >= 2) {
      return { item, field: assertSafeCliArg("field", parts.slice(1).join("/")) };
    }
    return { item };
  }
  return { item: trimmed };
}

function extractBwOriginsAndHosts(uris?: readonly BwItemUri[]): {
  origins: string[];
  hosts: string[];
  urlRoutes: VaultFetchRouteRule[];
} {
  const origins: string[] = [];
  const hosts: string[] = [];
  const seenOrigins = new Set<string>();
  const seenHosts = new Set<string>();
  const hostPathPrefixes = new Map<string, Set<string>>();

  for (const entry of uris ?? []) {
    if (typeof entry.uri !== "string" || entry.uri.trim().length === 0) continue;
    const raw = entry.uri.trim();
    if (/[\s]/.test(raw)) continue;
    try {
      const parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
      const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (host.length === 0 || !host.includes(".")) continue;
      if (!seenOrigins.has(parsed.origin)) {
        seenOrigins.add(parsed.origin);
        origins.push(parsed.origin);
      }
      if (!seenHosts.has(host)) {
        seenHosts.add(host);
        hosts.push(host);
      }
      let prefixes = hostPathPrefixes.get(host);
      if (prefixes === undefined) {
        prefixes = new Set<string>();
        hostPathPrefixes.set(host, prefixes);
      }
      prefixes.add(parsed.pathname || "/");
    } catch {
      // Ignore non-URL URI strings.
    }
  }

  const urlRoutes: VaultFetchRouteRule[] = [];
  for (const [host, prefixes] of hostPathPrefixes.entries()) {
    const explicitSubpaths = [...prefixes].filter((p) => p !== "/");
    if (explicitSubpaths.length > 0) {
      urlRoutes.push({ host, pathPrefixes: explicitSubpaths });
    }
  }
  return { origins, hosts, urlRoutes };
}

function parseListField(raw?: string): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function extractBwFetchPolicy(
  fields: readonly BwItemField[] | undefined,
  uriHosts: readonly string[],
  urlRoutes: readonly VaultFetchRouteRule[] = [],
): VaultFetchPolicyConfig {
  const hostSet = new Set<string>(uriHosts);
  let allowedRoutes: string[] = [];
  let allowedMethods: string[] = [];

  for (const field of fields ?? []) {
    const key = (field.name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (typeof field.value !== "string" || field.value.trim().length === 0) continue;
    if (key === "allowed_hosts" || key === "allowed_host") {
      for (const h of parseListField(field.value)) hostSet.add(h.toLowerCase());
    } else if (key === "allowed_routes" || key === "allowed_paths") {
      allowedRoutes = [...allowedRoutes, ...parseListField(field.value)];
    } else if (key === "allowed_methods") {
      allowedMethods = [
        ...allowedMethods,
        ...parseListField(field.value).map((m) => m.toUpperCase()),
      ];
    }
  }

  const allowedHosts = [...hostSet];
  let routes: VaultFetchRouteRule[] | undefined;
  if (allowedRoutes.length > 0 && allowedHosts.length > 0) {
    routes = allowedHosts.map((host) => ({
      host,
      pathPrefixes: allowedRoutes,
      ...(allowedMethods.length > 0 ? { methods: allowedMethods } : {}),
    }));
  } else if (urlRoutes.length > 0) {
    routes = urlRoutes.map((r) => ({
      ...r,
      ...(allowedMethods.length > 0 ? { methods: allowedMethods } : {}),
    }));
  }

  return {
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
    ...(routes !== undefined ? { routes } : {}),
    ...(allowedMethods.length > 0 ? { allowedMethods } : {}),
  };
}

function classifyBwFailure(result: CommandRunResult): BrokerRefusal {
  if (result.notFound === true) {
    return new BrokerRefusal(
      "provider_unavailable",
      "Bitwarden CLI (bw) is not installed or unavailable on PATH",
    );
  }
  if (result.aborted === true) {
    return new BrokerRefusal("vault_unlock_cancelled", "Bitwarden operation was cancelled");
  }
  if (result.timedOut === true) {
    return new BrokerRefusal("vault_unlock_timeout", "Bitwarden CLI command timed out");
  }
  const lower = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (
    lower.includes("invalid master password") ||
    lower.includes("unlock denied") ||
    lower.includes("user canceled") ||
    lower.includes("user cancelled") ||
    lower.includes("denied")
  ) {
    return new BrokerRefusal(
      "vault_unlock_denied",
      "Bitwarden vault unlock was denied or cancelled",
    );
  }
  if (
    lower.includes("vault is locked") ||
    lower.includes("not logged in") ||
    lower.includes("unauthenticated") ||
    lower.includes("locked")
  ) {
    return new BrokerRefusal("vault_locked", "Bitwarden vault is locked or unauthenticated");
  }
  if (lower.includes("not found")) {
    return new BrokerRefusal("credential_not_found", "Bitwarden item was not found");
  }
  // Never include raw subprocess stdout/stderr in worker-visible errors.
  return new BrokerRefusal("vault_provider_error", `Bitwarden CLI failed (exit ${result.exitCode})`);
}

/**
 * Bitwarden CLI (`bw`) `VaultProvider` adapter:
 * - Zero shell interpolation (`execFile`)
 * - Passes `BW_SESSION` exclusively via subprocess environment (never CLI argv)
 * - Integrates with `UnlockCoordinator` and unified `LocalVaultFetchPolicy`
 */
export function createBitwardenVaultProvider(
  options: BitwardenProviderOptions = {},
): VaultProvider {
  const runner = options.runner ?? execFileCommandRunner;
  const bwBin = options.bwBin ?? "bw";
  const unlockCoordinator = options.unlockCoordinator ?? new UnlockCoordinator();
  const fetchPolicy =
    options.fetchPolicy ??
    new LocalVaultFetchPolicy({
      ...(options.ceremonyGate !== undefined ? { ceremonyGate: options.ceremonyGate } : {}),
      ...(options.fetchPolicyConfig !== undefined
        ? { defaultPolicy: options.fetchPolicyConfig }
        : {}),
    });

  const resolveAccountAppDataDir = (account?: string): string | undefined => {
    if (account === undefined || options.accountAppDataDirs === undefined) {
      return undefined;
    }
    const target = account.trim().toLowerCase();
    for (const [key, value] of Object.entries(options.accountAppDataDirs)) {
      if (key.trim().toLowerCase() === target) {
        const trimmed = value.trim();
        if (trimmed.length === 0 || trimmed.includes("\0")) {
          throw new BrokerRefusal(
            "invalid_arguments",
            `Invalid Bitwarden appdata directory configured for account "${account}"`,
          );
        }
        return trimmed;
      }
    }
    return undefined;
  };

  const buildBwEnv = (sessionToken?: string, account?: string): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    const appDataDir = resolveAccountAppDataDir(account);
    if (appDataDir !== undefined) {
      env["BITWARDENCLI_APPDATA_DIR"] = appDataDir;
    }
    if (sessionToken !== undefined && sessionToken.length > 0) {
      env["BW_SESSION"] = sessionToken;
    }
    return env;
  };

  const runBw = async (
    args: readonly string[],
    opts: {
      readonly account?: string | undefined;
      readonly sessionToken?: string | undefined;
      readonly stdin?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<CommandRunResult> => {
    return await runner(bwBin, {
      args,
      env: buildBwEnv(opts.sessionToken, opts.account),
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  };

  const effectiveAccount = (account?: string): string | undefined => {
    const candidate = account ?? options.defaultAccount;
    return candidate !== undefined && candidate.trim().length > 0
      ? assertSafeCliArg("account", candidate)
      : undefined;
  };

  const readLiveBwStatus = async (
    account: string | undefined,
    sessionToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<BwStatusRecord> => {
    const statusRes = await runBw(["status"], { account, sessionToken, signal });
    if (statusRes.exitCode !== 0) {
      throw classifyBwFailure(statusRes);
    }
    try {
      return JSON.parse(statusRes.stdout) as BwStatusRecord;
    } catch {
      throw new BrokerRefusal("vault_provider_error", "Bitwarden CLI returned malformed status JSON");
    }
  };

  const verifyAccountPostCommand = async (
    resolvedAccount: string | undefined,
    sessionToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (resolvedAccount === undefined) {
      return;
    }
    const liveStatus = await readLiveBwStatus(resolvedAccount, sessionToken, signal);
    if (liveStatus.status !== "unlocked") {
      unlockCoordinator.invalidate("bitwarden", resolvedAccount);
      throw new BrokerRefusal(
        "vault_locked",
        "Bitwarden CLI session is no longer unlocked after credential access",
      );
    }
    const liveEmail =
      typeof liveStatus.userEmail === "string" ? liveStatus.userEmail.trim() : "";
    if (liveEmail.length === 0 || liveEmail.toLowerCase() !== resolvedAccount.toLowerCase()) {
      unlockCoordinator.invalidate("bitwarden", resolvedAccount);
      throw new BrokerRefusal(
        "account_mismatch",
        `Bitwarden CLI active account changed during command execution; expected "${resolvedAccount}"`,
      );
    }
  };

  const performUnlock = async (
    requestedAccount: string | undefined,
    signal?: AbortSignal,
  ): Promise<VaultUnlockResult> => {
    const statusObj = await readLiveBwStatus(requestedAccount, undefined, signal);
    if (statusObj.status === "unauthenticated") {
      throw new BrokerRefusal("vault_locked", "Bitwarden CLI is not logged in");
    }
    // Bind explicit account selector to the verified active Bitwarden CLI account before unlock/access.
    const activeEmail = typeof statusObj.userEmail === "string" ? statusObj.userEmail.trim() : "";
    if (requestedAccount !== undefined) {
      if (activeEmail.length === 0 || activeEmail.toLowerCase() !== requestedAccount.toLowerCase()) {
        throw new BrokerRefusal(
          "account_mismatch",
          `Bitwarden CLI active account does not match requested account "${requestedAccount}"`,
        );
      }
    }
    const appDataDir = resolveAccountAppDataDir(requestedAccount);
    const ambientSessionToken = buildBwEnv(undefined, requestedAccount)["BW_SESSION"]?.trim();
    const boundEnvToken =
      ambientSessionToken !== undefined && ambientSessionToken.length > 0
        ? ambientSessionToken
        : undefined;

    if (statusObj.status === "unlocked") {
      // Never proceed tokenless against an ambient unlocked CLI when an explicit account
      // selector was requested: without an isolated BITWARDENCLI_APPDATA_DIR or an
      // account-bound BW_SESSION token, subsequent commands cannot be bound safely.
      if (requestedAccount !== undefined && appDataDir === undefined && boundEnvToken === undefined) {
        throw new BrokerRefusal(
          "account_binding_unavailable",
          `Bitwarden CLI is unlocked without an account-bound BW_SESSION token or isolated BITWARDENCLI_APPDATA_DIR for account "${requestedAccount}"`,
        );
      }
      if (boundEnvToken !== undefined) {
        options.ceremonyGate?.registerSecretMarker(boundEnvToken);
      }
      return {
        unlocked: true,
        ...(boundEnvToken !== undefined ? { sessionToken: boundEnvToken } : {}),
        ...(activeEmail.length > 0 ? { verifiedAccount: activeEmail } : {}),
      };
    }

    await options.onUnlockPrompt?.({
      provider: "bitwarden",
      ...(requestedAccount !== undefined ? { account: requestedAccount } : {}),
      reason: "Bitwarden interactive unlock required",
    });
    const unlockRes = await runBw(["unlock", "--raw"], { account: requestedAccount, signal });
    if (unlockRes.exitCode !== 0) {
      throw classifyBwFailure(unlockRes);
    }
    const token = unlockRes.stdout.trim();
    if (token.length === 0) {
      throw new BrokerRefusal("vault_locked", "Bitwarden unlock did not produce a session token");
    }
    let verifiedAccount = activeEmail;
    if (requestedAccount !== undefined) {
      // Re-verify account identity with the newly issued BW_SESSION token before caching
      // so an account switch between `bw status` and `bw unlock --raw` cannot bind a wrong token.
      const postUnlockStatus = await readLiveBwStatus(requestedAccount, token, signal);
      const postUnlockEmail =
        typeof postUnlockStatus.userEmail === "string" ? postUnlockStatus.userEmail.trim() : "";
      if (postUnlockStatus.status !== "unlocked") {
        throw new BrokerRefusal(
          "vault_locked",
          "Bitwarden session token did not leave the vault unlocked",
        );
      }
      if (
        postUnlockEmail.length === 0 ||
        postUnlockEmail.toLowerCase() !== requestedAccount.toLowerCase()
      ) {
        throw new BrokerRefusal(
          "account_mismatch",
          `Bitwarden CLI active account changed during unlock; expected "${requestedAccount}"`,
        );
      }
      verifiedAccount = postUnlockEmail;
    }
    options.ceremonyGate?.registerSecretMarker(token);
    return {
      unlocked: true,
      sessionToken: token,
      ...(verifiedAccount.length > 0 ? { verifiedAccount } : {}),
    };
  };

  const ensureUnlocked = async (
    account: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    const resolvedAccount = effectiveAccount(account);
    const appDataDir = resolveAccountAppDataDir(resolvedAccount);
    let verifiedDuringThisCall = false;
    const state = await unlockCoordinator.ensureUnlocked(
      "bitwarden",
      resolvedAccount,
      async (unlockSignal) => {
        verifiedDuringThisCall = true;
        return await performUnlock(resolvedAccount, unlockSignal);
      },
      {
        ...(signal !== undefined ? { signal } : {}),
        ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
      },
    );
    if (
      resolvedAccount !== undefined &&
      (state.verifiedAccount === undefined ||
        state.verifiedAccount.toLowerCase() !== resolvedAccount.toLowerCase())
    ) {
      unlockCoordinator.invalidate("bitwarden", resolvedAccount);
      throw new BrokerRefusal(
        "account_mismatch",
        `Bitwarden CLI active account does not match requested account "${resolvedAccount}"`,
      );
    }
    if (resolvedAccount !== undefined && appDataDir === undefined && state.sessionToken === undefined) {
      unlockCoordinator.invalidate("bitwarden", resolvedAccount);
      throw new BrokerRefusal(
        "account_binding_unavailable",
        `Bitwarden CLI has no account-bound BW_SESSION token or isolated BITWARDENCLI_APPDATA_DIR for account "${resolvedAccount}"`,
      );
    }

    // Bitwarden CLI has no per-command account flag and operates against either an
    // isolated BITWARDENCLI_APPDATA_DIR or the ambient CLI profile. On cached unlock
    // hits within TTL, re-verify live `bw status` when an explicit account is requested
    // (or when no session token was bound) so an ambient account switch between calls
    // can never leak across accounts.
    if (!verifiedDuringThisCall && (resolvedAccount !== undefined || state.sessionToken === undefined)) {
      const liveStatus = await readLiveBwStatus(resolvedAccount, state.sessionToken, signal);
      if (liveStatus.status === "unauthenticated") {
        unlockCoordinator.invalidate("bitwarden", resolvedAccount);
        throw new BrokerRefusal("vault_locked", "Bitwarden CLI is not logged in");
      }
      const liveEmail =
        typeof liveStatus.userEmail === "string" ? liveStatus.userEmail.trim() : "";
      if (resolvedAccount !== undefined) {
        if (liveEmail.length === 0 || liveEmail.toLowerCase() !== resolvedAccount.toLowerCase()) {
          unlockCoordinator.invalidate("bitwarden", resolvedAccount);
          throw new BrokerRefusal(
            "account_mismatch",
            `Bitwarden CLI active account does not match requested account "${resolvedAccount}"`,
          );
        }
      } else if (
        state.verifiedAccount !== undefined &&
        liveEmail.length > 0 &&
        liveEmail.toLowerCase() !== state.verifiedAccount.toLowerCase()
      ) {
        unlockCoordinator.invalidate("bitwarden", resolvedAccount);
        throw new BrokerRefusal(
          "account_mismatch",
          "Bitwarden CLI active account changed after unlock; re-authenticate explicitly",
        );
      }
      if (liveStatus.status !== "unlocked") {
        unlockCoordinator.invalidate("bitwarden", resolvedAccount);
        const reunlocked = await unlockCoordinator.ensureUnlocked(
          "bitwarden",
          resolvedAccount,
          (unlockSignal) => performUnlock(resolvedAccount, unlockSignal),
          {
            ...(signal !== undefined ? { signal } : {}),
            ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
          },
        );
        return reunlocked.sessionToken;
      }
    }
    return state.sessionToken;
  };

  const getItem = async (
    itemSelector: string,
    account: string | undefined,
    sessionToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<BwItemRecord> => {
    const safeItem = assertSafeCliArg("item", itemSelector);
    const resolvedAccount = effectiveAccount(account);
    const res = await runBw(["get", "item", "--", safeItem], {
      account: resolvedAccount,
      sessionToken,
      signal,
    });
    if (res.exitCode !== 0) {
      const err = classifyBwFailure(res);
      if (err.code === "vault_locked") {
        unlockCoordinator.invalidate("bitwarden", resolvedAccount);
      }
      throw err;
    }
    // Re-verify active account identity before parsing/returning or registering any secret
    // so an account switch between pre-verification and `bw get item` cannot leak across accounts.
    await verifyAccountPostCommand(resolvedAccount, sessionToken, signal);
    try {
      const item = JSON.parse(res.stdout) as BwItemRecord;
      if (typeof item.login?.password === "string" && item.login.password.length >= 3) {
        options.ceremonyGate?.registerSecretMarker(item.login.password);
      }
      for (const field of item.fields ?? []) {
        if (
          typeof field.value === "string" &&
          field.value.length >= 3 &&
          (field.type === 1 || /(?:password|secret|token|key)/i.test(field.name ?? ""))
        ) {
          options.ceremonyGate?.registerSecretMarker(field.value);
        }
      }
      return item;
    } catch {
      throw new BrokerRefusal("vault_provider_error", "Bitwarden CLI returned malformed item JSON");
    }
  };

  return {
    id: "bitwarden",

    status: async (opts) => {
      const resolvedAccount = effectiveAccount(opts?.account);
      const res = await runBw(["status"], { account: resolvedAccount, signal: opts?.signal });
      if (res.notFound === true) {
        return { available: false, unlocked: false, reason: "Bitwarden CLI (bw) is not installed" };
      }
      if (res.exitCode !== 0) {
        const err = classifyBwFailure(res);
        return { available: true, unlocked: false, reason: err.message };
      }
      try {
        const parsed = JSON.parse(res.stdout) as BwStatusRecord;
        return {
          available: true,
          unlocked: parsed.status === "unlocked",
          ...(parsed.status !== "unlocked"
            ? { reason: `Bitwarden vault status is ${parsed.status ?? "unknown"}` }
            : {}),
        };
      } catch {
        return { available: true, unlocked: false, reason: "Malformed Bitwarden status output" };
      }
    },

    unlock: async (opts) => {
      const resolvedAccount = effectiveAccount(opts?.account);
      const state = await unlockCoordinator.ensureUnlocked(
        "bitwarden",
        resolvedAccount,
        (unlockSignal) => performUnlock(resolvedAccount, unlockSignal),
        {
          ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
          ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
        },
      );
      return {
        unlocked: true,
        expiresAt: state.expiresAt,
        ...(state.sessionToken !== undefined ? { sessionToken: state.sessionToken } : {}),
        ...(state.verifiedAccount !== undefined ? { verifiedAccount: state.verifiedAccount } : {}),
      };
    },

    list: async (filter) => {
      const resolvedAccount = effectiveAccount(filter?.account);
      const sessionToken = await ensureUnlocked(filter?.account, filter?.signal);
      const res = await runBw(["list", "items"], {
        account: resolvedAccount,
        sessionToken,
        signal: filter?.signal,
      });
      if (res.exitCode !== 0) {
        const err = classifyBwFailure(res);
        if (err.code === "vault_locked") {
          unlockCoordinator.invalidate("bitwarden", resolvedAccount);
        }
        throw err;
      }
      await verifyAccountPostCommand(resolvedAccount, sessionToken, filter?.signal);
      let items: BwItemRecord[];
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        items = Array.isArray(parsed) ? (parsed as BwItemRecord[]) : [];
      } catch {
        throw new BrokerRefusal("vault_provider_error", "Bitwarden CLI returned malformed list JSON");
      }

      return items
        .map((item): VaultEntrySummary => {
          const { origins } = extractBwOriginsAndHosts(item.login?.uris);
          return {
            id: `bw://${item.id}`,
            provider: "bitwarden",
            service: item.name ?? item.id,
            kind: item.type === 2 ? "note" : "login",
            ...(typeof item.login?.username === "string" && item.login.username.length > 0
              ? { usernameHint: item.login.username }
              : {}),
            origins,
          };
        })
        .filter((entry) => {
          if (
            filter?.service !== undefined &&
            !entry.service.toLowerCase().includes(filter.service.toLowerCase())
          ) {
            return false;
          }
          if (filter?.origin !== undefined) {
            const needle = filter.origin.toLowerCase();
            if (!entry.origins.some((o) => o.toLowerCase().includes(needle))) {
              return false;
            }
          }
          return true;
        });
    },

    resolveLoginSecret: async (credentialId, topOrigin, opts) => {
      const ref = parseBitwardenRef(credentialId);
      let targetHost: string;
      try {
        const parsedOrigin = new URL(topOrigin);
        if (parsedOrigin.protocol !== "https:" && parsedOrigin.protocol !== "http:") {
          throw new Error("unsupported protocol");
        }
        targetHost = parsedOrigin.hostname.toLowerCase().replace(/\.$/, "");
        if (targetHost.length === 0) throw new Error("empty host");
      } catch {
        throw new BrokerRefusal("invalid_arguments", `Invalid login topOrigin: ${topOrigin}`);
      }

      const sessionToken = await ensureUnlocked(opts?.account, opts?.signal);
      let item: BwItemRecord;
      try {
        item = await getItem(ref.item, opts?.account, sessionToken, opts?.signal);
      } catch (err) {
        if (err instanceof BrokerRefusal && err.code === "credential_not_found") {
          return null;
        }
        throw err;
      }
      const { hosts } = extractBwOriginsAndHosts(item.login?.uris);
      const customPolicy = extractBwFetchPolicy(item.fields, hosts);
      const allowedLoginHosts = customPolicy.allowedHosts ?? [];
      // Fail closed: never fill credentials without an explicit authorized destination host.
      if (allowedLoginHosts.length === 0 || !hostAllowedByCredential(targetHost, allowedLoginHosts)) {
        throw new BrokerRefusal(
          "host_not_allowed",
          `Bitwarden credential ${credentialId} is not authorized for origin ${topOrigin}`,
        );
      }
      const password = item.login?.password;
      if (typeof password !== "string" || password.length === 0) return null;
      options.ceremonyGate?.registerSecretMarker(password);
      return {
        username: item.login?.username ?? "",
        password,
      };
    },

    fetch: async (params) => {
      const ref = parseBitwardenRef(params.credentialId);
      const sessionToken = await ensureUnlocked(params.account, params.signal);
      const item = await getItem(ref.item, params.account, sessionToken, params.signal);

      const { hosts, urlRoutes } = extractBwOriginsAndHosts(item.login?.uris);
      const itemPolicy = extractBwFetchPolicy(item.fields, hosts, urlRoutes);

      const secretMap: Record<string, string> = {};
      if (typeof item.login?.username === "string" && item.login.username.length > 0) {
        secretMap["username"] = item.login.username;
      }
      if (typeof item.login?.password === "string" && item.login.password.length > 0) {
        secretMap["password"] = item.login.password;
      }
      for (const field of item.fields ?? []) {
        if (typeof field.name === "string" && typeof field.value === "string" && field.value.length > 0) {
          secretMap[field.name] = field.value;
        }
      }

      const primarySecret =
        ref.field !== undefined
          ? secretMap[ref.field]
          : secretMap["api_key"] ?? secretMap["token"] ?? secretMap["value"] ?? item.login?.password;

      const hasItemAllowlist =
        (itemPolicy.allowedHosts !== undefined && itemPolicy.allowedHosts.length > 0) ||
        (itemPolicy.routes !== undefined && itemPolicy.routes.length > 0);
      const hasConfigAllowlist =
        (options.fetchPolicyConfig?.allowedHosts !== undefined &&
          options.fetchPolicyConfig.allowedHosts.length > 0) ||
        (options.fetchPolicyConfig?.routes !== undefined &&
          options.fetchPolicyConfig.routes.length > 0) ||
        fetchPolicy.hasConfiguredAllowlist();
      if (!hasItemAllowlist && !hasConfigAllowlist) {
        throw new BrokerRefusal(
          "host_not_allowed",
          `Bitwarden credential ${params.credentialId} has no allowed hosts configured for vault.fetch`,
        );
      }

      const policyLayers: VaultFetchPolicyConfig[] = [
        ...(options.fetchPolicyConfig !== undefined ? [options.fetchPolicyConfig] : []),
        ...(hasItemAllowlist ? [itemPolicy] : []),
      ];

      return await fetchPolicy.executeFetch({
        url: params.url,
        ...(params.method !== undefined ? { method: params.method } : {}),
        ...(params.headers !== undefined ? { headers: params.headers } : {}),
        ...(params.body !== undefined ? { body: params.body } : {}),
        secrets: secretMap,
        ...(primarySecret !== undefined ? { primarySecret } : {}),
        ...(item.login?.username !== undefined ? { username: item.login.username } : {}),
        ...(item.login?.password !== undefined ? { password: item.login.password } : {}),
        policy: policyLayers,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
    },

    reconcileCapture: async (operationId, opts) => {
      const sessionToken = await ensureUnlocked(opts?.account, opts?.signal);
      const listRes = await runBw(["list", "items"], {
        account: opts?.account,
        sessionToken,
        signal: opts?.signal,
      });
      if (listRes.exitCode !== 0) {
        throw new BrokerRefusal(
          "outcome_unknown",
          "Bitwarden reconciliation list failed; reconcile before creating a new credential",
        );
      }
      const rawStdout = listRes.stdout.trim();
      if (rawStdout.length === 0) {
        throw new BrokerRefusal(
          "outcome_unknown",
          "Bitwarden reconciliation list returned empty output; reconcile before creating a new credential",
        );
      }
      let parsedList: unknown;
      try {
        parsedList = JSON.parse(rawStdout);
      } catch {
        throw new BrokerRefusal(
          "outcome_unknown",
          "Bitwarden reconciliation list returned malformed JSON; reconcile before creating a new credential",
        );
      }
      if (!Array.isArray(parsedList)) {
        throw new BrokerRefusal(
          "outcome_unknown",
          "Bitwarden reconciliation list returned non-array JSON; reconcile before creating a new credential",
        );
      }
      const items = parsedList as BwItemRecord[];
      const found = items.find((item) =>
        (item?.fields ?? []).some(
          (f) => f.name === "squire_operation_id" && f.value === operationId,
        ),
      );
      if (found === undefined || typeof found.id !== "string" || found.id.length === 0) {
        return null;
      }
      return { entryId: `bw://${found.id}`, stored: true as const, provider: "bitwarden" as const };
    },

    capture: async (params) => {
      if (params.fields === undefined || Object.keys(params.fields).length === 0) {
        throw new BrokerRefusal(
          "invalid_arguments",
          "vault.capture requires non-empty fields to persist in Bitwarden",
        );
      }
      const sessionToken = await ensureUnlocked(params.account, params.signal);
      for (const value of Object.values(params.fields)) {
        if (value.length >= 3) {
          options.ceremonyGate?.registerSecretMarker(value);
        }
      }

      if (params.operationId !== undefined || params.createOnly === true) {
        const listRes = await runBw(["list", "items"], {
          account: params.account,
          sessionToken,
          signal: params.signal,
        });
        if (listRes.exitCode !== 0) {
          throw new BrokerRefusal(
            "outcome_unknown",
            "Bitwarden pre-create verification list failed; reconcile before creating a new credential",
          );
        }
        const rawStdout = listRes.stdout.trim();
        if (rawStdout.length === 0) {
          throw new BrokerRefusal(
            "outcome_unknown",
            "Bitwarden pre-create verification list returned empty output; reconcile before creating a new credential",
          );
        }
        let parsedList: unknown;
        try {
          parsedList = JSON.parse(rawStdout);
        } catch {
          throw new BrokerRefusal(
            "outcome_unknown",
            "Bitwarden pre-create verification list returned malformed JSON; reconcile before creating a new credential",
          );
        }
        if (!Array.isArray(parsedList)) {
          throw new BrokerRefusal(
            "outcome_unknown",
            "Bitwarden pre-create verification list returned non-array JSON; reconcile before creating a new credential",
          );
        }
        const existingItems = parsedList as BwItemRecord[];
        if (params.operationId !== undefined) {
          const byOp = existingItems.find((item) =>
            (item.fields ?? []).some(
              (f) => f.name === "squire_operation_id" && f.value === params.operationId,
            ),
          );
          if (byOp !== undefined && typeof byOp.id === "string" && byOp.id.length > 0) {
            if (
              typeof byOp.name === "string" &&
              byOp.name.trim().length > 0 &&
              byOp.name.trim().toLowerCase() !== params.name.trim().toLowerCase()
            ) {
              throw new BrokerRefusal(
                "operation_parameter_mismatch",
                `Bitwarden item tagged with operationId "${params.operationId}" belongs to a different credential intent`,
              );
            }
            return {
              entryId: `bw://${byOp.id}`,
              stored: true,
              provider: "bitwarden" as const,
              created: false,
            };
          }
        }
        if (params.createOnly === true) {
          const targetName = params.name.trim().toLowerCase();
          const collision = existingItems.find(
            (item) => (item.name ?? "").trim().toLowerCase() === targetName,
          );
          if (collision !== undefined) {
            throw new BrokerRefusal(
              "credential_already_exists",
              `Create-only capture refused: Bitwarden item "${params.name}" already exists`,
            );
          }
        }
      }

      const customFields: Array<{ name: string; value: string; type: number }> = [];
      for (const [label, value] of Object.entries(params.fields)) {
        if (params.kind === "login" && (label === "username" || label === "login" || label === "password")) {
          continue;
        }
        customFields.push({
          name: label,
          value,
          type: /(?:password|secret|token|key)/i.test(label) ? 1 : 0,
        });
      }
      if (params.operationId !== undefined) {
        customFields.push({
          name: "squire_operation_id",
          value: params.operationId,
          type: 0,
        });
      }

      const template =
        params.kind === "login"
          ? {
              type: 1,
              name: params.name,
              login: {
                username: params.fields.username ?? params.fields.login ?? null,
                password: params.fields.password ?? null,
                uris: [{ match: null, uri: params.origin }],
              },
              fields: customFields,
            }
          : {
              type: 2,
              name: params.name,
              secureNote: { type: 0 },
              notes: `origin: ${params.origin}`,
              fields: customFields,
            };

      // Pass base64-encoded JSON via stdin so plaintext secrets never appear in process argv.
      const encoded = Buffer.from(JSON.stringify(template), "utf8").toString("base64");
      const res = await runBw(["create", "item"], {
        account: params.account,
        sessionToken,
        stdin: encoded,
        signal: params.signal,
      });
      if (res.exitCode !== 0) {
        throw classifyBwFailure(res);
      }
      try {
        const created = JSON.parse(res.stdout) as BwItemRecord;
        if (typeof created.id !== "string" || created.id.length === 0) {
          throw new Error("missing item id");
        }
        return {
          entryId: `bw://${created.id}`,
          stored: true,
          provider: "bitwarden" as const,
          ...(params.createOnly === true || params.operationId !== undefined
            ? { created: true }
            : {}),
        };
      } catch {
        throw new BrokerRefusal(
          "vault_provider_error",
          "Bitwarden CLI returned malformed JSON after item creation",
        );
      }
    },

    reveal: async (params) => {
      if (options.revealApprover === undefined) {
        return {
          status: "denied",
          code: "reveal_requires_approval",
          message: "Direct secret reveal from Bitwarden requires explicit human approval",
        };
      }
      const ref = parseBitwardenRef(params.ref);
      const account = effectiveAccount(params.account);
      const targetField = params.field ?? ref.field;
      const approvalCtx = {
        provider: "bitwarden" as const,
        ref: params.ref,
        ...(targetField !== undefined ? { field: targetField } : {}),
        ...(account !== undefined ? { account } : {}),
        reason: params.reason,
      };
      if (params.approvalId === undefined) {
        const started = await options.revealApprover.requestApproval(approvalCtx);
        return {
          status: "approval_pending",
          approvalId: started.approvalId,
          approvalUrl: started.approvalUrl,
        };
      }
      const verification = await options.revealApprover.verifyApproval(params.approvalId, approvalCtx);
      if (!verification.approved) {
        if (verification.pending === true) {
          return {
            status: "approval_pending",
            approvalId: verification.approvalId,
            approvalUrl: verification.approvalUrl,
          };
        }
        return {
          status: "denied",
          code: verification.code ?? "reveal_requires_approval",
          message: verification.message ?? "Bitwarden reveal approval denied",
        };
      }
      const sessionToken = await ensureUnlocked(params.account, params.signal);
      const item = await getItem(ref.item, params.account, sessionToken, params.signal);
      const fields: Record<string, string> = {};
      if (typeof item.login?.username === "string" && item.login.username.length > 0) {
        fields["username"] = item.login.username;
      }
      if (typeof item.login?.password === "string" && item.login.password.length > 0) {
        fields["password"] = item.login.password;
      }
      for (const f of item.fields ?? []) {
        if (typeof f.name === "string" && typeof f.value === "string" && f.value.length > 0) {
          fields[f.name] = f.value;
        }
      }
      let revealedValue: string;
      if (targetField !== undefined) {
        const matchedKey = Object.keys(fields).find(
          (k) => k.toLowerCase() === targetField.toLowerCase(),
        );
        if (matchedKey === undefined) {
          throw new BrokerRefusal(
            "field_not_found",
            `Bitwarden credential does not contain field "${targetField}"`,
          );
        }
        revealedValue = fields[matchedKey]!;
      } else {
        const values = Object.values(fields);
        if (values.length === 1) {
          revealedValue = values[0]!;
        } else {
          throw new BrokerRefusal(
            "invalid_arguments",
            "vault.reveal requires `field` when a Bitwarden item has multiple fields",
          );
        }
      }
      if (typeof options.revealApprover.consumeApproval !== "function") {
        return {
          status: "denied",
          code: "reveal_requires_approval",
          message: "Bitwarden reveal approver does not implement atomic approval consumption",
        };
      }
      const consumed = await options.revealApprover.consumeApproval(params.approvalId, approvalCtx);
      if (!consumed.approved) {
        if (consumed.pending === true) {
          return {
            status: "approval_pending",
            approvalId: consumed.approvalId,
            approvalUrl: consumed.approvalUrl,
          };
        }
        return {
          status: "denied",
          code: consumed.code ?? "reveal_requires_approval",
          message: consumed.message ?? "Bitwarden reveal approval denied",
        };
      }
      return { status: "revealed", value: revealedValue };
    },

    resolveOtpSecret: async (sourceId, topOrigin, resolveOptions) => {
      const sessionToken = await ensureUnlocked(resolveOptions?.account, resolveOptions?.signal);
      let targetUrl: URL | null = null;
      try {
        const u = new URL(topOrigin);
        if (u.protocol === "http:" || u.protocol === "https:") {
          targetUrl = u;
        }
      } catch {
        targetUrl = null;
      }
      if (targetUrl === null) {
        return {
          status: "unavailable" as const,
          reason: `Invalid OTP target origin: ${topOrigin}`,
        };
      }
      const targetOrigin = targetUrl.origin;
      const targetHost = targetUrl.hostname.toLowerCase();
      const targetPort = targetUrl.port;
      const isLoopback =
        targetHost === "127.0.0.1" || targetHost === "localhost" || targetHost === "[::1]";

      const uriEntryMatchesTopOrigin = (entry: BwItemUri | undefined): boolean => {
        const rawUri = entry?.uri?.trim();
        if (!rawUri) return false;
        // Bitwarden match policy: 5 = Never, 4 = RegExp (do not widen automatically).
        if (entry?.match === 5 || entry?.match === 4) return false;
        // Explicit BaseDomain policy (`match === 0`): authorize exact scheme & port + same host/subdomain.
        if (entry?.match === 0) {
          if (rawUri.includes("://")) {
            try {
              const parsed = new URL(rawUri);
              const itemHost = parsed.hostname.toLowerCase();
              return (
                parsed.protocol === targetUrl.protocol &&
                parsed.port === targetPort &&
                (targetHost === itemHost || targetHost.endsWith(`.${itemHost}`))
              );
            } catch {
              return false;
            }
          }
          if (targetUrl.protocol !== "https:" && !isLoopback) return false;
          try {
            const parsed = new URL(`https://${rawUri}`);
            const itemHost = parsed.hostname.toLowerCase();
            const portOk = parsed.port.length > 0 ? parsed.port === targetPort : targetPort === "" || isLoopback;
            return portOk && (targetHost === itemHost || targetHost.endsWith(`.${itemHost}`));
          } catch {
            return false;
          }
        }
        // Default / Host / StartsWith / Exact: explicit URLs MUST match exact origin (scheme + hostname + port).
        if (rawUri.includes("://")) {
          try {
            return new URL(rawUri).origin === targetOrigin;
          } catch {
            return false;
          }
        }
        if (targetUrl.protocol !== "https:" && !isLoopback) return false;
        try {
          const parsed = new URL(`https://${rawUri}`);
          const hostMatches = parsed.hostname.toLowerCase() === targetHost;
          const portMatches = parsed.port.length > 0 ? parsed.port === targetPort : targetPort === "" || isLoopback;
          return hostMatches && portMatches;
        } catch {
          return false;
        }
      };

      let itemId: string | null = null;
      if (sourceId !== undefined && sourceId.trim().length > 0) {
        const trimmed = sourceId.trim();
        itemId = trimmed.startsWith("bw://") ? trimmed.slice("bw://".length) : trimmed;
        // Enforce allowed-origin verification even for explicit item IDs!
        const itemRes = await runBw(["get", "item", assertSafeCliArg("itemId", itemId)], {
          account: resolveOptions?.account,
          sessionToken,
          signal: resolveOptions?.signal,
        });
        if (itemRes.exitCode !== 0 || itemRes.stdout.trim().length === 0) {
          return {
            status: "unavailable" as const,
            reason: "Unable to verify Bitwarden item metadata for OTP origin binding",
          };
        }
        let itemMeta: BwItemRecord;
        try {
          itemMeta = JSON.parse(itemRes.stdout.trim()) as BwItemRecord;
        } catch {
          return { status: "unavailable" as const, reason: "Malformed Bitwarden item JSON" };
        }
        const uris = itemMeta.login?.uris ?? [];
        if (!uris.some((u) => uriEntryMatchesTopOrigin(u))) {
          throw new BrokerRefusal(
            "origin_mismatch",
            `Bitwarden item "${itemId}" is not authorized for origin ${topOrigin}`,
          );
        }
      } else {
        const listRes = await runBw(["list", "items"], {
          account: resolveOptions?.account,
          sessionToken,
          signal: resolveOptions?.signal,
        });
        if (listRes.exitCode !== 0 || listRes.stdout.trim().length === 0) {
          return {
            status: "unavailable" as const,
            reason: "Unable to list Bitwarden items for OTP resolution",
          };
        }
        let items: BwItemRecord[];
        try {
          const parsed = JSON.parse(listRes.stdout.trim()) as unknown;
          if (!Array.isArray(parsed)) {
            return { status: "unavailable" as const, reason: "Unexpected Bitwarden list output" };
          }
          items = parsed as BwItemRecord[];
        } catch {
          return { status: "unavailable" as const, reason: "Malformed Bitwarden list JSON" };
        }
        const matches = items.filter((it) =>
          (it.login?.uris ?? []).some((u) => uriEntryMatchesTopOrigin(u)),
        );
        if (matches.length === 0) {
          return { status: "unavailable" as const, reason: `No Bitwarden item matches ${topOrigin}` };
        }
        if (matches.length > 1) {
          return {
            status: "ambiguous" as const,
            candidateCount: matches.length,
            reason: `Multiple Bitwarden items (${matches.length}) match ${topOrigin}; specify sourceId`,
          };
        }
        itemId = matches[0]!.id;
      }
      const otpRes = await runBw(["get", "totp", assertSafeCliArg("itemId", itemId)], {
        account: resolveOptions?.account,
        sessionToken,
        signal: resolveOptions?.signal,
      });
      const code = otpRes.stdout.trim();
      if (otpRes.exitCode !== 0 || code.length === 0) {
        return {
          status: "unavailable" as const,
          reason: "Bitwarden item does not have a TOTP configured",
        };
      }
      options.ceremonyGate?.registerSecretMarker(code);
      return { status: "available" as const, code };
    },
  };
}
