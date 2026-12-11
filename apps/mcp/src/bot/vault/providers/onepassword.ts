import { createHash } from "node:crypto";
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

export interface OnePasswordProviderOptions {
  readonly runner?: CommandRunner;
  readonly opBin?: string;
  readonly defaultAccount?: string;
  readonly defaultVault?: string;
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

interface ParsedOnePasswordRef {
  readonly vault?: string;
  readonly item: string;
  readonly section?: string;
  readonly field?: string;
  readonly fullRef?: string;
}

interface OpItemUrl {
  readonly href?: string;
  readonly primary?: boolean;
}

interface OpItemField {
  readonly id?: string;
  readonly label?: string;
  readonly purpose?: string;
  readonly type?: string;
  readonly value?: string;
  readonly section?: { readonly id?: string; readonly label?: string };
}

interface OpItemListRecord {
  readonly id: string;
  readonly title?: string;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly vault?: { readonly id?: string; readonly name?: string };
  readonly urls?: readonly OpItemUrl[];
  readonly additional_information?: string;
}

interface OpItemDetailRecord extends OpItemListRecord {
  readonly fields?: readonly OpItemField[];
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseOnePasswordRef(credentialId: string, defaultVault?: string): ParsedOnePasswordRef {
  const trimmed = assertSafeCliArg("credentialId", credentialId);
  if (trimmed.toLowerCase().startsWith("op://")) {
    const rest = trimmed.slice("op://".length);
    const parts = rest.split("/").filter((seg) => seg.length > 0).map(safeDecodeSegment);
    if (parts.length < 2) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid 1Password reference "${credentialId}": expected op://<vault>/<item>[/<field>]`,
      );
    }
    const vault = assertSafeCliArg("vault", parts[0]!);
    const item = assertSafeCliArg("item", parts[1]!);
    if (parts.length === 2) {
      return { vault, item };
    }
    if (parts.length === 3) {
      return {
        vault,
        item,
        field: assertSafeCliArg("field", parts[2]!),
        fullRef: trimmed,
      };
    }
    return {
      vault,
      item,
      section: assertSafeCliArg("section", parts[2]!),
      field: assertSafeCliArg("field", parts.slice(3).join("/")),
      fullRef: trimmed,
    };
  }
  return {
    item: trimmed,
    ...(defaultVault !== undefined && defaultVault.trim().length > 0
      ? { vault: assertSafeCliArg("vault", defaultVault) }
      : {}),
  };
}

function extractOriginsAndHosts(urls?: readonly OpItemUrl[]): {
  origins: string[];
  hosts: string[];
  urlRoutes: VaultFetchRouteRule[];
} {
  const origins: string[] = [];
  const hosts: string[] = [];
  const seenOrigins = new Set<string>();
  const seenHosts = new Set<string>();
  const hostPathPrefixes = new Map<string, Set<string>>();

  for (const entry of urls ?? []) {
    if (typeof entry.href !== "string" || entry.href.trim().length === 0) continue;
    const raw = entry.href.trim();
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
      // Preserve explicit path prefixes (e.g. `https://api.example.com/v1/`) when present.
      const path = parsed.pathname || "/";
      prefixes.add(path);
    } catch {
      // Ignore malformed URL hints in item metadata.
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

function mapOpCategory(category?: string): VaultEntrySummary["kind"] {
  const normalized = (category ?? "").toUpperCase();
  if (normalized === "LOGIN" || normalized === "PASSWORD") return "login";
  if (normalized === "API_CREDENTIAL" || normalized === "SERVER" || normalized === "DATABASE") {
    return "api_key";
  }
  if (normalized === "SECURE_NOTE") return "note";
  return "login";
}

function parseListField(raw?: string): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function extractCustomFetchPolicy(
  fields: readonly OpItemField[] | undefined,
  urlHosts: readonly string[],
  urlRoutes: readonly VaultFetchRouteRule[] = [],
): VaultFetchPolicyConfig {
  const hostSet = new Set<string>(urlHosts);
  let allowedRoutes: string[] = [];
  let allowedMethods: string[] = [];

  for (const field of fields ?? []) {
    const key = (field.label ?? field.id ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (typeof field.value !== "string" || field.value.trim().length === 0) continue;
    if (key === "allowed_hosts" || key === "allowed_host") {
      for (const h of parseListField(field.value)) {
        hostSet.add(h.toLowerCase());
      }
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

function isSecretField(field: OpItemField): boolean {
  const type = (field.type ?? "").toUpperCase();
  const purpose = (field.purpose ?? "").toUpperCase();
  const key = (field.label ?? field.id ?? "").toLowerCase();
  if (type === "CONCEALED" || purpose === "PASSWORD") return true;
  return /(?:password|passphrase|secret|token|key|credential|otp|totp)/i.test(key);
}

function classifyOpFailure(result: CommandRunResult): BrokerRefusal {
  if (result.notFound === true) {
    return new BrokerRefusal(
      "provider_unavailable",
      "1Password CLI (op) is not installed or unavailable on PATH",
    );
  }
  if (result.aborted === true) {
    return new BrokerRefusal("vault_unlock_cancelled", "1Password operation was cancelled");
  }
  if (result.timedOut === true) {
    return new BrokerRefusal("vault_unlock_timeout", "1Password CLI command timed out");
  }
  const lower = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (
    lower.includes("user canceled") ||
    lower.includes("user cancelled") ||
    lower.includes("authorization denied") ||
    lower.includes("biometric") ||
    lower.includes("touch id") ||
    lower.includes("prompt dismissed") ||
    lower.includes("permission denied") ||
    lower.includes("unlock denied") ||
    lower.includes("cancelled by user")
  ) {
    return new BrokerRefusal(
      "vault_unlock_denied",
      "1Password unlock was denied or cancelled by the owner",
    );
  }
  if (
    lower.includes("not currently signed in") ||
    lower.includes("account is not signed in") ||
    lower.includes("sign in") ||
    lower.includes("locked") ||
    lower.includes("session expired") ||
    lower.includes("unauthorized") ||
    lower.includes("401")
  ) {
    return new BrokerRefusal("vault_locked", "1Password vault is locked or not signed in");
  }
  if (
    lower.includes("isn't an item") ||
    lower.includes("not found") ||
    lower.includes("could not find") ||
    lower.includes("no item found")
  ) {
    return new BrokerRefusal("credential_not_found", "1Password item was not found");
  }
  // Never include raw subprocess stdout/stderr in worker-visible errors.
  return new BrokerRefusal("vault_provider_error", `1Password CLI failed (exit ${result.exitCode})`);
}

/**
 * 1Password CLI (`op`) `VaultProvider` adapter:
 * - Zero shell interpolation (`execFile` with explicit argv)
 * - Coalesced, cancellable, expiring unlock prompts via `UnlockCoordinator`
 * - Zero secret leakage into outputs, receipts, or error messages
 * - Broker-local authenticated `vault.fetch()` through unified `LocalVaultFetchPolicy`
 */
export function createOnePasswordVaultProvider(
  options: OnePasswordProviderOptions = {},
): VaultProvider {
  const runner = options.runner ?? execFileCommandRunner;
  const opBin = options.opBin ?? "op";
  const unlockCoordinator = options.unlockCoordinator ?? new UnlockCoordinator();
  const fetchPolicy =
    options.fetchPolicy ??
    new LocalVaultFetchPolicy({
      ...(options.ceremonyGate !== undefined ? { ceremonyGate: options.ceremonyGate } : {}),
      ...(options.fetchPolicyConfig !== undefined
        ? { defaultPolicy: options.fetchPolicyConfig }
        : {}),
    });

  const effectiveAccount = (account?: string): string | undefined => {
    const candidate = account ?? options.defaultAccount;
    return candidate !== undefined && candidate.trim().length > 0
      ? assertSafeCliArg("account", candidate)
      : undefined;
  };

  const buildOpEnv = (account?: string, sessionToken?: string): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    if (sessionToken !== undefined && sessionToken.length > 0) {
      const acctSlug = (account ?? "default").replace(/[^A-Za-z0-9_]/g, "_");
      env[`OP_SESSION_${acctSlug}`] = sessionToken;
      env["OP_SESSION_TOKEN"] = sessionToken;
    }
    return env;
  };

  const runOp = async (
    args: readonly string[],
    opts: {
      readonly account?: string | undefined;
      readonly sessionToken?: string | undefined;
      readonly stdin?: string | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly positionalArgs?: readonly string[];
    } = {},
  ): Promise<CommandRunResult> => {
    const fullArgs = [...args];
    if (opts.account !== undefined) {
      fullArgs.push("--account", opts.account);
    }
    if (opts.positionalArgs !== undefined && opts.positionalArgs.length > 0) {
      fullArgs.push("--", ...opts.positionalArgs);
    }
    return await runner(opBin, {
      args: fullArgs,
      env: buildOpEnv(opts.account, opts.sessionToken),
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  };

  const performUnlock = async (
    account: string | undefined,
    signal?: AbortSignal,
  ): Promise<VaultUnlockResult> => {
    // First probe `op whoami --format json` (which also triggers Touch ID / desktop integration when enabled).
    const probe = await runOp(["whoami", "--format", "json"], { account, signal });
    if (probe.exitCode === 0) {
      return { unlocked: true };
    }
    const probeErr = classifyOpFailure(probe);
    if (probeErr.code !== "vault_locked") {
      throw probeErr;
    }

    // Vault is locked / not signed in: surface foreground/owner handback before triggering interactive `op signin --raw`.
    await options.onUnlockPrompt?.({
      provider: "1password",
      ...(account !== undefined ? { account } : {}),
      reason: "1Password interactive unlock required",
    });
    const signin = await runOp(["signin", "--raw"], { account, signal });
    if (signin.exitCode !== 0) {
      throw classifyOpFailure(signin);
    }
    const token = signin.stdout.trim();
    if (token.length > 0) {
      options.ceremonyGate?.registerSecretMarker(token);
      return { unlocked: true, sessionToken: token };
    }
    return { unlocked: true };
  };

  const ensureUnlocked = async (
    account: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    const state = await unlockCoordinator.ensureUnlocked(
      "1password",
      account,
      (unlockSignal) => performUnlock(account, unlockSignal),
      {
        ...(signal !== undefined ? { signal } : {}),
        ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
      },
    );
    return state.sessionToken;
  };

  const fetchItemJson = async (
    ref: ParsedOnePasswordRef,
    account: string | undefined,
    sessionToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<OpItemDetailRecord> => {
    const args = ["item", "get", "--format", "json"];
    if (ref.vault !== undefined) {
      args.push("--vault", ref.vault);
    }
    const res = await runOp(args, {
      account,
      sessionToken,
      signal,
      positionalArgs: [ref.item],
    });
    if (res.exitCode !== 0) {
      const classified = classifyOpFailure(res);
      if (classified.code === "vault_locked") {
        unlockCoordinator.invalidate("1password", account);
      }
      throw classified;
    }
    try {
      const parsed = JSON.parse(res.stdout) as OpItemDetailRecord;
      // Immediately register every concealed/secret field value in CeremonyGate.
      for (const field of parsed.fields ?? []) {
        if (typeof field.value === "string" && field.value.length >= 3 && isSecretField(field)) {
          options.ceremonyGate?.registerSecretMarker(field.value);
        }
      }
      return parsed;
    } catch {
      throw new BrokerRefusal(
        "vault_provider_error",
        "1Password CLI returned malformed JSON for item details",
      );
    }
  };

  return {
    id: "1password",

    status: async (opts) => {
      const account = effectiveAccount(opts?.account);
      const res = await runOp(["whoami", "--format", "json"], {
        account,
        signal: opts?.signal,
      });
      if (res.exitCode === 0) {
        return { available: true, unlocked: true };
      }
      if (res.notFound === true) {
        return { available: false, unlocked: false, reason: "1Password CLI (op) is not installed" };
      }
      const err = classifyOpFailure(res);
      return { available: true, unlocked: false, reason: err.message };
    },

    unlock: async (opts) => {
      const account = effectiveAccount(opts?.account);
      const state = await unlockCoordinator.ensureUnlocked(
        "1password",
        account,
        (unlockSignal) => performUnlock(account, unlockSignal),
        {
          ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
          ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
        },
      );
      return {
        unlocked: true,
        expiresAt: state.expiresAt,
        ...(state.sessionToken !== undefined ? { sessionToken: state.sessionToken } : {}),
      };
    },

    list: async (filter) => {
      const account = effectiveAccount(filter?.account);
      const sessionToken = await ensureUnlocked(account, filter?.signal);
      const args = ["item", "list", "--format", "json"];
      if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
        args.push("--vault", assertSafeCliArg("vault", options.defaultVault));
      }
      const res = await runOp(args, { account, sessionToken, signal: filter?.signal });
      if (res.exitCode !== 0) {
        const classified = classifyOpFailure(res);
        if (classified.code === "vault_locked") {
          unlockCoordinator.invalidate("1password", account);
        }
        throw classified;
      }
      let items: OpItemListRecord[];
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        items = Array.isArray(parsed) ? (parsed as OpItemListRecord[]) : [];
      } catch {
        throw new BrokerRefusal(
          "vault_provider_error",
          "1Password CLI returned malformed JSON for item list",
        );
      }

      return items
        .map((item): VaultEntrySummary => {
          const vaultRef = item.vault?.name ?? item.vault?.id ?? options.defaultVault ?? "Private";
          const { origins } = extractOriginsAndHosts(item.urls);
          return {
            id: `op://${vaultRef}/${item.id}`,
            provider: "1password",
            service: item.title ?? item.id,
            kind: mapOpCategory(item.category),
            ...(typeof item.additional_information === "string" &&
            item.additional_information.length > 0
              ? { usernameHint: item.additional_information }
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
      const account = effectiveAccount(opts?.account);
      const ref = parseOnePasswordRef(credentialId, options.defaultVault);
      const sessionToken = await ensureUnlocked(account, opts?.signal);

      let item: OpItemDetailRecord;
      try {
        item = await fetchItemJson(ref, account, sessionToken, opts?.signal);
      } catch (err) {
        if (err instanceof BrokerRefusal && err.code === "credential_not_found") {
          return null;
        }
        throw err;
      }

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

      const { hosts: urlHosts } = extractOriginsAndHosts(item.urls);
      const customPolicy = extractCustomFetchPolicy(item.fields, urlHosts);
      const allowedLoginHosts = customPolicy.allowedHosts ?? [];
      // Fail closed: never fill credentials without an explicit authorized destination host.
      if (allowedLoginHosts.length === 0 || !hostAllowedByCredential(targetHost, allowedLoginHosts)) {
        throw new BrokerRefusal(
          "host_not_allowed",
          `1Password credential ${credentialId} is not authorized for origin ${topOrigin}`,
        );
      }

      const fields = item.fields ?? [];
      const usernameField =
        fields.find((f) => f.purpose?.toUpperCase() === "USERNAME") ??
        fields.find((f) =>
          ["username", "login", "email", "user", "identifier"].includes(
            (f.label ?? f.id ?? "").trim().toLowerCase(),
          ),
        );
      const passwordField =
        fields.find((f) => f.purpose?.toUpperCase() === "PASSWORD") ??
        fields.find((f) =>
          ["password", "passphrase"].includes((f.label ?? f.id ?? "").trim().toLowerCase()),
        );

      const password = passwordField?.value;
      if (typeof password !== "string" || password.length === 0) {
        return null;
      }
      options.ceremonyGate?.registerSecretMarker(password);
      return {
        username: typeof usernameField?.value === "string" ? usernameField.value : "",
        password,
      };
    },

    fetch: async (params) => {
      const account = effectiveAccount(params.account);
      const ref = parseOnePasswordRef(params.credentialId, options.defaultVault);
      const sessionToken = await ensureUnlocked(account, params.signal);

      const secretMap: Record<string, string> = {};
      let primarySecret: string | undefined;
      let username: string | undefined;
      let password: string | undefined;
      let itemPolicy: VaultFetchPolicyConfig = {};

      let itemLoaded = false;
      try {
        const item = await fetchItemJson(ref, account, sessionToken, params.signal);
        itemLoaded = true;
        const { hosts: urlHosts, urlRoutes } = extractOriginsAndHosts(item.urls);
        itemPolicy = extractCustomFetchPolicy(item.fields, urlHosts, urlRoutes);

        for (const field of item.fields ?? []) {
          if (typeof field.value !== "string" || field.value.length === 0) continue;
          if (field.id) secretMap[field.id] = field.value;
          if (field.label) secretMap[field.label] = field.value;
          const purpose = (field.purpose ?? "").toUpperCase();
          if (purpose === "USERNAME" && username === undefined) username = field.value;
          if (purpose === "PASSWORD" && password === undefined) password = field.value;
        }
        if (ref.field !== undefined) {
          const matchedField = (item.fields ?? []).find(
            (f) =>
              (f.label?.toLowerCase() === ref.field!.toLowerCase() ||
                f.id?.toLowerCase() === ref.field!.toLowerCase()) &&
              (ref.section === undefined ||
                f.section?.label?.toLowerCase() === ref.section.toLowerCase() ||
                f.section?.id?.toLowerCase() === ref.section.toLowerCase()),
          );
          if (typeof matchedField?.value === "string" && matchedField.value.length > 0) {
            primarySecret = matchedField.value;
            secretMap["value"] = matchedField.value;
          }
        }
      } catch (err) {
        // If caller supplied a direct `op://vault/item/field` secret ref and `op item get`
        // wasn't available, fall through to `op read` ONLY if policy hosts/routes exist.
        if (ref.fullRef === undefined || !(err instanceof BrokerRefusal) || err.code !== "credential_not_found") {
          throw err;
        }
      }

      if (ref.fullRef !== undefined && primarySecret === undefined) {
        const readRes = await runOp(["read"], {
          account,
          sessionToken,
          signal: params.signal,
          positionalArgs: [ref.fullRef],
        });
        if (readRes.exitCode !== 0) {
          throw classifyOpFailure(readRes);
        }
        const readVal = readRes.stdout.replace(/\r?\n$/, "");
        if (readVal.length === 0) {
          throw new BrokerRefusal(
            "credential_not_found",
            `1Password reference ${params.credentialId} resolved to an empty value`,
          );
        }
        options.ceremonyGate?.registerSecretMarker(readVal);
        primarySecret = readVal;
        secretMap["value"] = readVal;
        if (ref.field !== undefined) {
          secretMap[ref.field] = readVal;
        }
      } else if (!itemLoaded) {
        throw new BrokerRefusal(
          "credential_not_found",
          `1Password credential ${params.credentialId} was not found`,
        );
      }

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
          `1Password credential ${params.credentialId} has no allowed hosts or routes configured for vault.fetch`,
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
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
        policy: policyLayers,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
    },

    reconcileCapture: async (operationId, opts) => {
      const account = effectiveAccount(opts?.account);
      const sessionToken = await ensureUnlocked(account, opts?.signal);
      const opTag = `trusty-squire-op:${
        /^[a-zA-Z0-9:_-]{1,64}$/.test(operationId)
          ? operationId
          : createHash("sha256").update(operationId).digest("hex").slice(0, 32)
      }`;
      const listArgs = ["item", "list", "--tags", assertSafeCliArg("tag", opTag), "--format", "json"];
      if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
        listArgs.push("--vault", assertSafeCliArg("vault", options.defaultVault));
      }
      const listRes = await runOp(listArgs, {
        account,
        sessionToken,
        signal: opts?.signal,
      });
      if (listRes.exitCode !== 0) {
        throw new BrokerRefusal(
          "outcome_unknown",
          "1Password reconciliation list failed; reconcile before creating a new credential",
        );
      }
      const rawStdout = listRes.stdout.trim();
      if (rawStdout.length === 0) {
        throw new BrokerRefusal(
          "outcome_unknown",
          "1Password reconciliation list returned empty output; reconcile before creating a new credential",
        );
      }
      let items: unknown;
      try {
        items = JSON.parse(rawStdout);
      } catch {
        throw new BrokerRefusal(
          "outcome_unknown",
          "1Password reconciliation list returned malformed JSON; reconcile before creating a new credential",
        );
      }
      if (!Array.isArray(items)) {
        throw new BrokerRefusal(
          "outcome_unknown",
          "1Password reconciliation list returned non-array JSON; reconcile before creating a new credential",
        );
      }
      const found = (items as OpItemListRecord[]).find(
        (it) => typeof it?.id === "string" && it.id.length > 0,
      );
      if (found === undefined) return null;
      const vaultRef = found.vault?.name ?? found.vault?.id ?? options.defaultVault ?? "Private";
      return {
        entryId: `op://${vaultRef}/${found.id}`,
        stored: true as const,
        provider: "1password" as const,
      };
    },

    capture: async (params) => {
      const account = effectiveAccount(params.account);
      if (params.fields === undefined || Object.keys(params.fields).length === 0) {
        throw new BrokerRefusal(
          "invalid_arguments",
          "vault.capture requires non-empty fields to persist in 1Password",
        );
      }
      const sessionToken = await ensureUnlocked(account, params.signal);
      for (const value of Object.values(params.fields)) {
        if (value.length >= 3) {
          options.ceremonyGate?.registerSecretMarker(value);
        }
      }

      const opTag =
        params.operationId !== undefined
          ? `trusty-squire-op:${
              /^[a-zA-Z0-9:_-]{1,64}$/.test(params.operationId)
                ? params.operationId
                : createHash("sha256").update(params.operationId).digest("hex").slice(0, 32)
            }`
          : undefined;

      if (opTag !== undefined || params.createOnly === true) {
        const listArgs = ["item", "list", "--format", "json"];
        if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
          listArgs.push("--vault", assertSafeCliArg("vault", options.defaultVault));
        }
        const existingRes = await runOp(listArgs, {
          account,
          sessionToken,
          signal: params.signal,
        });
        if (existingRes.exitCode !== 0) {
          throw new BrokerRefusal(
            "outcome_unknown",
            "1Password pre-create verification list failed; reconcile before creating a new credential",
          );
        }
        const rawStdout = existingRes.stdout.trim();
        if (rawStdout.length === 0) {
          throw new BrokerRefusal(
            "outcome_unknown",
            "1Password pre-create verification list returned empty output; reconcile before creating a new credential",
          );
        }
        let parsedList: unknown;
        try {
          parsedList = JSON.parse(rawStdout);
        } catch {
          throw new BrokerRefusal(
            "outcome_unknown",
            "1Password pre-create verification list returned malformed JSON; reconcile before creating a new credential",
          );
        }
        if (!Array.isArray(parsedList)) {
          throw new BrokerRefusal(
            "outcome_unknown",
            "1Password pre-create verification list returned non-array JSON; reconcile before creating a new credential",
          );
        }
        const existingItems = parsedList as OpItemListRecord[];
        if (opTag !== undefined) {
          const byOp = existingItems.find((it) => (it.tags ?? []).includes(opTag));
          if (byOp !== undefined) {
            if (
              typeof byOp.title === "string" &&
              byOp.title.trim().length > 0 &&
              byOp.title.trim().toLowerCase() !== params.name.trim().toLowerCase()
            ) {
              throw new BrokerRefusal(
                "operation_parameter_mismatch",
                `1Password item tagged with operationId "${params.operationId}" belongs to a different credential intent`,
              );
            }
            const vaultRef =
              byOp.vault?.name ?? byOp.vault?.id ?? options.defaultVault ?? "Private";
            return {
              entryId: `op://${vaultRef}/${byOp.id}`,
              stored: true,
              provider: "1password" as const,
              created: false,
            };
          }
        }
        if (params.createOnly === true) {
          const targetName = params.name.trim().toLowerCase();
          const collision = existingItems.find(
            (it) => (it.title ?? "").trim().toLowerCase() === targetName,
          );
          if (collision !== undefined) {
            throw new BrokerRefusal(
              "credential_already_exists",
              `Create-only capture refused: 1Password item "${params.name}" already exists`,
            );
          }
        }
      }

      const category =
        params.kind === "login"
          ? "LOGIN"
          : params.kind === "api_key"
            ? "API_CREDENTIAL"
            : "SECURE_NOTE";
      const template = {
        title: params.name,
        category,
        ...(opTag !== undefined ? { tags: [opTag] } : {}),
        urls: [{ primary: true, href: params.origin }],
        fields: Object.entries(params.fields).map(([label, value]) => ({
          id: label,
          label,
          type: /(?:password|secret|token|key)/i.test(label) ? "CONCEALED" : "STRING",
          ...(label === "username" || label === "login" ? { purpose: "USERNAME" } : {}),
          ...(label === "password" ? { purpose: "PASSWORD" } : {}),
          value,
        })),
      };

      const args = ["item", "create", "--format", "json", "-"];
      if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
        args.push("--vault", assertSafeCliArg("vault", options.defaultVault));
      }
      // Pass template JSON via stdin so plaintext secrets never appear in process argv.
      const res = await runOp(args, {
        account,
        sessionToken,
        stdin: JSON.stringify(template),
        signal: params.signal,
      });
      if (res.exitCode !== 0) {
        throw classifyOpFailure(res);
      }
      try {
        const created = JSON.parse(res.stdout) as OpItemListRecord;
        const vaultRef = created.vault?.name ?? created.vault?.id ?? options.defaultVault ?? "Private";
        return {
          entryId: `op://${vaultRef}/${created.id}`,
          stored: true,
          provider: "1password" as const,
          ...(params.createOnly === true || params.operationId !== undefined
            ? { created: true }
            : {}),
        };
      } catch {
        throw new BrokerRefusal(
          "vault_provider_error",
          "1Password CLI returned malformed JSON after item creation",
        );
      }
    },

    reveal: async (params) => {
      if (options.revealApprover === undefined) {
        return {
          status: "denied",
          code: "reveal_requires_approval",
          message: "Direct secret reveal from 1Password requires explicit human approval",
        };
      }
      const account = effectiveAccount(params.account);
      const ref = parseOnePasswordRef(params.ref, options.defaultVault);
      const targetField = params.field ?? ref.field;
      const approvalCtx = {
        provider: "1password" as const,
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
          message: verification.message ?? "1Password reveal approval denied",
        };
      }

      const sessionToken = await ensureUnlocked(account, params.signal);
      let revealedValue: string;
      if (ref.fullRef !== undefined && params.field === undefined) {
        const readRes = await runOp(["read"], {
          account,
          sessionToken,
          signal: params.signal,
          positionalArgs: [ref.fullRef],
        });
        if (readRes.exitCode !== 0) {
          throw classifyOpFailure(readRes);
        }
        revealedValue = readRes.stdout.replace(/\r?\n$/, "");
      } else {
        const item = await fetchItemJson(ref, account, sessionToken, params.signal);
        const fields = (item.fields ?? []).filter(
          (f): f is OpItemField & { value: string } => typeof f.value === "string" && f.value.length > 0,
        );
        if (targetField !== undefined) {
          const matched = fields.find(
            (f) =>
              f.id?.toLowerCase() === targetField.toLowerCase() ||
              f.label?.toLowerCase() === targetField.toLowerCase(),
          );
          if (matched === undefined) {
            throw new BrokerRefusal(
              "field_not_found",
              `1Password credential does not contain field "${targetField}"`,
            );
          }
          revealedValue = matched.value;
        } else if (fields.length === 1) {
          revealedValue = fields[0]!.value;
        } else {
          throw new BrokerRefusal(
            "invalid_arguments",
            "vault.reveal requires `field` when a 1Password item has multiple fields",
          );
        }
      }

      if (typeof options.revealApprover.consumeApproval !== "function") {
        return {
          status: "denied",
          code: "reveal_requires_approval",
          message: "1Password reveal approver does not implement atomic approval consumption",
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
          message: consumed.message ?? "1Password reveal approval denied",
        };
      }
      return { status: "revealed", value: revealedValue };
    },

    resolveOtpSecret: async (sourceId, topOrigin, resolveOptions) => {
      const account = effectiveAccount(resolveOptions?.account);
      const sessionToken = await ensureUnlocked(account, resolveOptions?.signal);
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

      const urlMatchesTopOrigin = (rawUrl: string | undefined): boolean => {
        if (!rawUrl) return false;
        const trimmed = rawUrl.trim();
        if (trimmed.length === 0) return false;
        // Explicit URLs must match exact origin (scheme + hostname + port; no subdomain or port widening).
        if (trimmed.includes("://")) {
          try {
            return new URL(trimmed).origin === targetOrigin;
          } catch {
            return false;
          }
        }
        // Bare host entries (no scheme) authorize exact hostname on HTTPS (or loopback) with default/matching port.
        if (targetUrl.protocol !== "https:" && !isLoopback) return false;
        try {
          const parsed = new URL(`https://${trimmed}`);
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
        const opMatch = /^op:\/\/[^/]+\/([^/]+)$/.exec(trimmed);
        itemId = opMatch !== null ? opMatch[1]! : trimmed;
        // Enforce allowed-origin verification even for explicit item IDs!
        const metaArgs = ["item", "get", assertSafeCliArg("itemId", itemId), "--format", "json"];
        if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
          metaArgs.push("--vault", assertSafeCliArg("vault", options.defaultVault));
        }
        const metaRes = await runOp(metaArgs, {
          account,
          sessionToken,
          signal: resolveOptions?.signal,
        });
        if (metaRes.exitCode !== 0 || metaRes.stdout.trim().length === 0) {
          return {
            status: "unavailable" as const,
            reason: "Unable to verify 1Password item metadata for OTP origin binding",
          };
        }
        let itemMeta: OpItemListRecord;
        try {
          itemMeta = JSON.parse(metaRes.stdout.trim()) as OpItemListRecord;
        } catch {
          return { status: "unavailable" as const, reason: "Malformed 1Password item JSON" };
        }
        const itemUrls = (itemMeta.urls ?? []).map((u) => u.href);
        if (!itemUrls.some((u) => urlMatchesTopOrigin(u))) {
          throw new BrokerRefusal(
            "origin_mismatch",
            `1Password item "${itemId}" is not authorized for origin ${topOrigin}`,
          );
        }
      } else {
        const listArgs = ["item", "list", "--format", "json"];
        if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
          listArgs.push("--vault", assertSafeCliArg("vault", options.defaultVault));
        }
        const listRes = await runOp(listArgs, {
          account,
          sessionToken,
          signal: resolveOptions?.signal,
        });
        if (listRes.exitCode !== 0 || listRes.stdout.trim().length === 0) {
          return {
            status: "unavailable" as const,
            reason: "Unable to list 1Password items for OTP resolution",
          };
        }
        let items: OpItemListRecord[];
        try {
          const parsed = JSON.parse(listRes.stdout.trim()) as unknown;
          if (!Array.isArray(parsed)) {
            return { status: "unavailable" as const, reason: "Unexpected 1Password list output" };
          }
          items = parsed as OpItemListRecord[];
        } catch {
          return { status: "unavailable" as const, reason: "Malformed 1Password list JSON" };
        }
        const matches = items.filter((it) =>
          (it.urls ?? []).some((u) => urlMatchesTopOrigin(u.href)),
        );
        if (matches.length === 0) {
          return { status: "unavailable" as const, reason: `No 1Password item matches ${topOrigin}` };
        }
        if (matches.length > 1) {
          return {
            status: "ambiguous" as const,
            candidateCount: matches.length,
            reason: `Multiple 1Password items (${matches.length}) match ${topOrigin}; specify sourceId`,
          };
        }
        itemId = matches[0]!.id;
      }
      const otpArgs = ["item", "get", assertSafeCliArg("itemId", itemId), "--otp"];
      if (options.defaultVault !== undefined && options.defaultVault.trim().length > 0) {
        otpArgs.push("--vault", assertSafeCliArg("vault", options.defaultVault));
      }
      const otpRes = await runOp(otpArgs, {
        account,
        sessionToken,
        signal: resolveOptions?.signal,
      });
      const code = otpRes.stdout.trim();
      if (otpRes.exitCode !== 0 || code.length === 0) {
        return {
          status: "unavailable" as const,
          reason: "1Password item does not have an OTP configured",
        };
      }
      options.ceremonyGate?.registerSecretMarker(code);
      return { status: "available" as const, code };
    },
  };
}
