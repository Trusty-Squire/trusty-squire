import type { CeremonyGate } from "../../broker/ceremony-gate.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import type { VaultEntrySummary } from "../../repl/broker-bridge.js";
import {
  LocalVaultFetchPolicy,
  hostAllowedByCredential,
  type VaultFetchPolicyConfig,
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

export interface KeychainProviderOptions {
  readonly runner?: CommandRunner;
  readonly platform?: NodeJS.Platform;
  readonly securityBin?: string;
  readonly secretToolBin?: string;
  readonly keychainPath?: string;
  readonly defaultAccount?: string;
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

interface ParsedKeychainRef {
  readonly service: string;
  readonly account?: string;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseKeychainRef(
  credentialId: string,
  explicitAccount?: string,
  defaultAccount?: string,
): ParsedKeychainRef {
  const trimmed = assertSafeCliArg("credentialId", credentialId);
  const validatedExplicit =
    explicitAccount !== undefined ? assertSafeCliArg("account", explicitAccount) : undefined;
  const validatedDefault =
    defaultAccount !== undefined && defaultAccount.trim().length > 0
      ? assertSafeCliArg("account", defaultAccount)
      : undefined;

  if (trimmed.toLowerCase().startsWith("keychain://")) {
    const rest = trimmed.slice("keychain://".length);
    const parts = rest.split("/").filter((s) => s.length > 0).map(safeDecode);
    if (parts.length === 0) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid keychain reference "${credentialId}": expected keychain://<service>[/<account>]`,
      );
    }
    const service = assertSafeCliArg("service", parts[0]!);
    const refAccount =
      parts.length >= 2 ? assertSafeCliArg("account", parts.slice(1).join("/")) : undefined;
    if (
      refAccount !== undefined &&
      validatedExplicit !== undefined &&
      refAccount !== validatedExplicit
    ) {
      throw new BrokerRefusal(
        "account_mismatch",
        `Keychain reference account "${refAccount}" does not match explicit account "${validatedExplicit}"`,
      );
    }
    const account = refAccount ?? validatedExplicit ?? validatedDefault;
    return {
      service,
      ...(account !== undefined ? { account } : {}),
    };
  }
  const account = validatedExplicit ?? validatedDefault;
  return {
    service: trimmed,
    ...(account !== undefined ? { account } : {}),
  };
}

function extractHostFromService(service: string): string | null {
  try {
    const url = new URL(service.includes("://") ? service : `https://${service}`);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

function classifyKeychainFailure(
  result: CommandRunResult,
  platform: NodeJS.Platform,
): BrokerRefusal {
  if (result.notFound === true) {
    const tool = platform === "darwin" ? "macOS security CLI" : "secret-tool";
    return new BrokerRefusal(
      "provider_unavailable",
      `OS keychain backend (${tool}) is not available on this host`,
    );
  }
  if (result.aborted === true) {
    return new BrokerRefusal("vault_unlock_cancelled", "OS keychain unlock or lookup was cancelled");
  }
  if (result.timedOut === true) {
    return new BrokerRefusal("vault_unlock_timeout", "OS keychain command timed out");
  }
  const lower = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (
    result.exitCode === 128 ||
    lower.includes("user canceled") ||
    lower.includes("user cancelled") ||
    lower.includes("errsecusercanceled") ||
    lower.includes("authorization denied") ||
    lower.includes("denied")
  ) {
    return new BrokerRefusal(
      "vault_unlock_denied",
      "OS keychain access was denied or cancelled by the owner",
    );
  }
  if (
    result.exitCode === 36 ||
    lower.includes("interaction is not allowed") ||
    lower.includes("keychain is locked") ||
    lower.includes("locked") ||
    lower.includes("cannot unlock")
  ) {
    return new BrokerRefusal("vault_locked", "OS keychain is locked");
  }
  if (
    result.exitCode === 44 ||
    lower.includes("could not be found") ||
    lower.includes("not found") ||
    lower.includes("no matching")
  ) {
    return new BrokerRefusal("credential_not_found", "Keychain item was not found");
  }
  // Never include raw subprocess stdout/stderr in worker-visible errors.
  return new BrokerRefusal(
    "vault_provider_error",
    `OS keychain command failed (exit ${result.exitCode})`,
  );
}

function parseDarwinDumpEntries(stdout: string): VaultEntrySummary[] {
  const entries: VaultEntrySummary[] = [];
  const blocks = stdout.split(/(?=^keychain:)/m);
  for (const block of blocks) {
    const svcMatch = /"svce"<blob>="([^"]+)"/.exec(block);
    const srvrMatch = /"srvr"<blob>="([^"]+)"/.exec(block);
    const acctMatch = /"acct"<blob>="([^"]+)"/.exec(block);
    const service = svcMatch?.[1] ?? srvrMatch?.[1];
    if (!service) continue;
    const account = acctMatch?.[1];
    const host = extractHostFromService(service);
    entries.push({
      id: account ? `keychain://${encodeURIComponent(service)}/${encodeURIComponent(account)}` : `keychain://${encodeURIComponent(service)}`,
      provider: "keychain",
      service,
      kind: "login",
      ...(account ? { usernameHint: account } : {}),
      origins: host !== null ? [`https://${host}`] : [],
    });
  }
  return entries;
}

function parseSecretToolSearchEntries(stdout: string): VaultEntrySummary[] {
  const entries: VaultEntrySummary[] = [];
  const blocks = stdout.split(/(?=^\[\/org\/)/m);
  for (const block of blocks) {
    const svcMatch = /^attribute\.service\s*=\s*(.+)$/m.exec(block);
    const acctMatch = /^attribute\.(?:account|username)\s*=\s*(.+)$/m.exec(block);
    const labelMatch = /^label\s*=\s*(.+)$/m.exec(block);
    const service = svcMatch?.[1]?.trim() ?? labelMatch?.[1]?.trim();
    if (!service) continue;
    const account = acctMatch?.[1]?.trim();
    const host = extractHostFromService(service);
    entries.push({
      id: account ? `keychain://${encodeURIComponent(service)}/${encodeURIComponent(account)}` : `keychain://${encodeURIComponent(service)}`,
      provider: "keychain",
      service,
      kind: "login",
      ...(account ? { usernameHint: account } : {}),
      origins: host !== null ? [`https://${host}`] : [],
    });
  }
  return entries;
}

/**
 * OS Keychain `VaultProvider` adapter (`security` on macOS, `secret-tool` on Linux).
 * Integrates with `UnlockCoordinator` and unified `LocalVaultFetchPolicy`.
 */
export function createKeychainVaultProvider(
  options: KeychainProviderOptions = {},
): VaultProvider {
  const runner = options.runner ?? execFileCommandRunner;
  const platform = options.platform ?? process.platform;
  const securityBin = options.securityBin ?? "/usr/bin/security";
  const secretToolBin = options.secretToolBin ?? "secret-tool";
  const unlockCoordinator = options.unlockCoordinator ?? new UnlockCoordinator();
  const fetchPolicy =
    options.fetchPolicy ??
    new LocalVaultFetchPolicy({
      ...(options.ceremonyGate !== undefined ? { ceremonyGate: options.ceremonyGate } : {}),
      ...(options.fetchPolicyConfig !== undefined
        ? { defaultPolicy: options.fetchPolicyConfig }
        : {}),
    });

  const assertSupportedPlatform = (): "darwin" | "linux" => {
    if (platform === "darwin" || platform === "linux") return platform;
    throw new BrokerRefusal(
      "provider_unavailable",
      `OS keychain provider is not supported on platform "${platform}"`,
    );
  };

  const runBackend = async (
    args: readonly string[],
    opts: { readonly stdin?: string | undefined; readonly signal?: AbortSignal | undefined } = {},
  ): Promise<CommandRunResult> => {
    const plat = assertSupportedPlatform();
    const bin = plat === "darwin" ? securityBin : secretToolBin;
    return await runner(bin, {
      args,
      env: options.env ?? process.env,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  };

  const performUnlock = async (signal?: AbortSignal): Promise<VaultUnlockResult> => {
    const plat = assertSupportedPlatform();
    if (plat === "darwin") {
      const infoArgs = ["show-keychain-info"];
      if (options.keychainPath !== undefined) infoArgs.push(assertSafeCliArg("keychainPath", options.keychainPath));
      const info = await runBackend(infoArgs, { signal });
      if (info.exitCode === 0) {
        return { unlocked: true };
      }
      const err = classifyKeychainFailure(info, plat);
      if (err.code !== "vault_locked") {
        throw err;
      }
      await options.onUnlockPrompt?.({
        provider: "keychain",
        reason: "OS keychain interactive unlock required",
      });
      const unlockArgs = ["unlock-keychain"];
      if (options.keychainPath !== undefined) unlockArgs.push(assertSafeCliArg("keychainPath", options.keychainPath));
      const unlocked = await runBackend(unlockArgs, { signal });
      if (unlocked.exitCode !== 0) {
        throw classifyKeychainFailure(unlocked, plat);
      }
      return { unlocked: true };
    }
    // Linux libsecret: probe `secret-tool search --all service trusty-squire-probe`
    const probe = await runBackend(["search", "--all", "service", "trusty-squire-probe"], { signal });
    if (probe.notFound === true) {
      throw classifyKeychainFailure(probe, plat);
    }
    if (probe.exitCode === 0 || classifyKeychainFailure(probe, plat).code === "credential_not_found") {
      return { unlocked: true };
    }
    throw classifyKeychainFailure(probe, plat);
  };

  const ensureUnlocked = async (account?: string, signal?: AbortSignal): Promise<void> => {
    await unlockCoordinator.ensureUnlocked(
      "keychain",
      account ?? options.defaultAccount,
      (unlockSignal) => performUnlock(unlockSignal),
      {
        ...(signal !== undefined ? { signal } : {}),
        ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
      },
    );
  };

  const readSecret = async (
    ref: ParsedKeychainRef,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    const plat = assertSupportedPlatform();
    let res: CommandRunResult;
    if (plat === "darwin") {
      const args = ["find-generic-password", "-s", ref.service, "-w"];
      if (ref.account !== undefined) {
        args.push("-a", ref.account);
      }
      if (options.keychainPath !== undefined) {
        args.push(assertSafeCliArg("keychainPath", options.keychainPath));
      }
      res = await runBackend(args, { signal });
    } else {
      const args = ["lookup", "service", ref.service];
      if (ref.account !== undefined) {
        args.push("account", ref.account);
      }
      res = await runBackend(args, { signal });
    }

    if (res.exitCode !== 0) {
      const err = classifyKeychainFailure(res, plat);
      if (err.code === "credential_not_found") return null;
      if (err.code === "vault_locked") {
        unlockCoordinator.invalidate("keychain", ref.account ?? options.defaultAccount);
      }
      throw err;
    }
    const secret = res.stdout.replace(/\r?\n$/, "");
    if (secret.length === 0) return null;
    options.ceremonyGate?.registerSecretMarker(secret);
    return secret;
  };

  return {
    id: "keychain",

    status: async (opts) => {
      if (platform !== "darwin" && platform !== "linux") {
        return {
          available: false,
          unlocked: false,
          reason: `OS keychain provider is not supported on platform "${platform}"`,
        };
      }
      try {
        const res =
          platform === "darwin"
            ? await runBackend(
                options.keychainPath !== undefined
                  ? ["show-keychain-info", assertSafeCliArg("keychainPath", options.keychainPath)]
                  : ["show-keychain-info"],
                { signal: opts?.signal },
              )
            : await runBackend(["search", "--all", "service", "trusty-squire-probe"], {
                signal: opts?.signal,
              });
        if (res.notFound === true) {
          return { available: false, unlocked: false, reason: "OS keychain CLI is not installed" };
        }
        if (res.exitCode === 0) {
          return { available: true, unlocked: true };
        }
        const err = classifyKeychainFailure(res, platform);
        if (platform === "linux" && err.code === "credential_not_found") {
          return { available: true, unlocked: true };
        }
        return { available: true, unlocked: false, reason: err.message };
      } catch (err) {
        return {
          available: false,
          unlocked: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },

    unlock: async (opts) => {
      const state = await unlockCoordinator.ensureUnlocked(
        "keychain",
        opts?.account ?? options.defaultAccount,
        (unlockSignal) => performUnlock(unlockSignal),
        {
          ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
          ...(options.unlockTtlMs !== undefined ? { ttlMs: options.unlockTtlMs } : {}),
        },
      );
      return { unlocked: true, expiresAt: state.expiresAt };
    },

    list: async (filter) => {
      const plat = assertSupportedPlatform();
      const targetAccount =
        filter?.account !== undefined
          ? assertSafeCliArg("account", filter.account)
          : options.defaultAccount !== undefined && options.defaultAccount.trim().length > 0
            ? assertSafeCliArg("account", options.defaultAccount)
            : undefined;
      await ensureUnlocked(targetAccount, filter?.signal);
      const res =
        plat === "darwin"
          ? await runBackend(
              options.keychainPath !== undefined
                ? ["dump-keychain", assertSafeCliArg("keychainPath", options.keychainPath)]
                : ["dump-keychain"],
              { signal: filter?.signal },
            )
          : await runBackend(
              filter?.service !== undefined
                ? ["search", "--all", "service", assertSafeCliArg("service", filter.service)]
                : ["search", "--all", "xdg:schema", "org.freedesktop.Secret.Generic"],
              { signal: filter?.signal },
            );

      if (res.exitCode !== 0) {
        const err = classifyKeychainFailure(res, plat);
        if (err.code === "credential_not_found") return [];
        throw err;
      }

      const entries =
        plat === "darwin"
          ? parseDarwinDumpEntries(res.stdout)
          : parseSecretToolSearchEntries(res.stdout);

      return entries.filter((entry) => {
        if (targetAccount !== undefined && entry.usernameHint !== targetAccount) {
          return false;
        }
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
      const ref = parseKeychainRef(credentialId, opts?.account, options.defaultAccount);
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

      const serviceHost = extractHostFromService(ref.service);
      const allowedLoginHosts = [
        ...(serviceHost !== null ? [serviceHost] : []),
        ...(options.fetchPolicyConfig?.allowedHosts ?? []),
      ];
      // Fail closed: never fill credentials without an explicit authorized destination host.
      if (allowedLoginHosts.length === 0 || !hostAllowedByCredential(targetHost, allowedLoginHosts)) {
        throw new BrokerRefusal(
          "host_not_allowed",
          `Keychain credential ${credentialId} is not authorized for origin ${topOrigin}`,
        );
      }

      await ensureUnlocked(ref.account, opts?.signal);
      const password = await readSecret(ref, opts?.signal);
      if (password === null) return null;
      return {
        username: ref.account ?? "",
        password,
      };
    },

    fetch: async (params) => {
      const ref = parseKeychainRef(params.credentialId, params.account, options.defaultAccount);
      await ensureUnlocked(ref.account, params.signal);
      const secret = await readSecret(ref, params.signal);
      if (secret === null) {
        throw new BrokerRefusal(
          "credential_not_found",
          `Keychain credential ${params.credentialId} was not found`,
        );
      }

      const derivedHost = extractHostFromService(ref.service);
      const hasDerivedHost = derivedHost !== null;
      const hasConfigAllowlist =
        (options.fetchPolicyConfig?.allowedHosts !== undefined &&
          options.fetchPolicyConfig.allowedHosts.length > 0) ||
        (options.fetchPolicyConfig?.routes !== undefined &&
          options.fetchPolicyConfig.routes.length > 0) ||
        fetchPolicy.hasConfiguredAllowlist();
      if (!hasDerivedHost && !hasConfigAllowlist) {
        throw new BrokerRefusal(
          "host_not_allowed",
          `Keychain credential ${params.credentialId} has no allowed hosts configured for vault.fetch`,
        );
      }

      const policyLayers: VaultFetchPolicyConfig[] = [
        ...(options.fetchPolicyConfig !== undefined ? [options.fetchPolicyConfig] : []),
        ...(hasDerivedHost ? [{ allowedHosts: [derivedHost] }] : []),
      ];

      return await fetchPolicy.executeFetch({
        url: params.url,
        ...(params.method !== undefined ? { method: params.method } : {}),
        ...(params.headers !== undefined ? { headers: params.headers } : {}),
        ...(params.body !== undefined ? { body: params.body } : {}),
        secrets: { value: secret },
        primarySecret: secret,
        ...(ref.account !== undefined ? { username: ref.account } : {}),
        policy: policyLayers,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
    },

    reveal: async (params) => {
      if (options.revealApprover === undefined) {
        return {
          status: "denied",
          code: "reveal_requires_approval",
          message: "Direct secret reveal from OS keychain requires explicit human approval",
        };
      }
      const ref = parseKeychainRef(params.ref, params.account, options.defaultAccount);
      const approvalCtx = {
        provider: "keychain" as const,
        ref: params.ref,
        ...(params.field !== undefined ? { field: params.field } : {}),
        ...(ref.account !== undefined ? { account: ref.account } : {}),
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
          message: verification.message ?? "OS keychain reveal approval denied",
        };
      }
      await ensureUnlocked(ref.account, params.signal);
      const secret = await readSecret(ref, params.signal);
      if (secret === null) {
        throw new BrokerRefusal(
          "credential_not_found",
          `Keychain credential ${params.ref} was not found`,
        );
      }
      if (typeof options.revealApprover.consumeApproval !== "function") {
        return {
          status: "denied",
          code: "reveal_requires_approval",
          message: "OS keychain reveal approver does not implement atomic approval consumption",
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
          message: consumed.message ?? "OS keychain reveal approval denied",
        };
      }
      return { status: "revealed", value: secret };
    },
  };
}
