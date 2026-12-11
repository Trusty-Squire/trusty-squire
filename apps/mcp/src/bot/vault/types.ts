import { execFile } from "node:child_process";
import type {
  VaultApprovalDecision,
  VaultApprovalRequest,
  VaultCardSecret,
  VaultCardSummary,
  VaultEntrySummary,
  VaultLoginSecret,
} from "../repl/broker-bridge.js";
import { BrokerRefusal } from "../broker/refusal.js";

export const VAULT_PROVIDER_IDS = ["squire", "1password", "keychain", "bitwarden"] as const;

export type VaultProviderId = (typeof VAULT_PROVIDER_IDS)[number];

const VAULT_PROVIDER_SET: ReadonlySet<string> = new Set(VAULT_PROVIDER_IDS);

const SCHEME_TO_PROVIDER: Readonly<Record<string, VaultProviderId>> = {
  vault: "squire",
  op: "1password",
  keychain: "keychain",
  bw: "bitwarden",
};

const REF_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;

export function isVaultProviderId(value: string): value is VaultProviderId {
  return VAULT_PROVIDER_SET.has(value);
}

export function assertVaultProviderId(value: string): VaultProviderId {
  const normalized = value.trim();
  if (!isVaultProviderId(normalized)) {
    throw new BrokerRefusal(
      "invalid_provider",
      `Unknown vault provider "${value}". Supported providers: ${VAULT_PROVIDER_IDS.join(", ")}`,
    );
  }
  return normalized;
}

/**
 * Inspect a credential reference for a vault provider scheme (`vault://`, `op://`,
 * `keychain://`, `bw://`). Returns `null` for bare IDs/service names with no scheme.
 * Throws `BrokerRefusal("invalid_provider", ...)` for unknown non-HTTP(S) schemes.
 */
export function parseProviderSchemeFromRef(ref: string): VaultProviderId | null {
  const match = REF_SCHEME_PATTERN.exec(ref.trim());
  if (match === null) return null;
  const scheme = match[1]!.toLowerCase();
  const mapped = SCHEME_TO_PROVIDER[scheme];
  if (mapped !== undefined) return mapped;
  throw new BrokerRefusal(
    "invalid_provider",
    `Unsupported vault reference scheme "${scheme}://". Supported schemes: vault://, op://, keychain://, bw://`,
  );
}

/**
 * Resolve the single target provider from an optional explicit `provider` selector
 * and an optional credential `ref`. Enforces strict consistency:
 * - Unknown `provider` -> `invalid_provider`
 * - Unknown ref scheme -> `invalid_provider`
 * - Explicit `provider` disagrees with `ref` scheme -> `provider_mismatch`
 * - Otherwise returns the explicit/scheme provider or `defaultProvider`.
 */
export function resolveTargetProvider(params: {
  readonly provider?: string | undefined;
  readonly ref?: string | undefined;
  readonly defaultProvider?: VaultProviderId | undefined;
}): VaultProviderId {
  const explicitProvider =
    params.provider !== undefined ? assertVaultProviderId(params.provider) : undefined;
  const schemeProvider =
    params.ref !== undefined ? parseProviderSchemeFromRef(params.ref) : null;

  if (
    explicitProvider !== undefined &&
    schemeProvider !== null &&
    explicitProvider !== schemeProvider
  ) {
    throw new BrokerRefusal(
      "provider_mismatch",
      `Vault provider "${explicitProvider}" does not match credential reference scheme for "${schemeProvider}"`,
    );
  }

  return schemeProvider ?? explicitProvider ?? params.defaultProvider ?? "squire";
}

export interface VaultListFilter {
  readonly service?: string;
  readonly origin?: string;
  readonly provider?: string;
  readonly account?: string;
  readonly signal?: AbortSignal;
}

export interface VaultLoginResolveOptions {
  readonly provider?: string;
  readonly account?: string;
  readonly signal?: AbortSignal;
}

export interface VaultOtpResolveOptions {
  readonly provider?: string;
  readonly account?: string;
  readonly signal?: AbortSignal;
}

export interface VaultCaptureParams {
  readonly name: string;
  readonly origin: string;
  readonly kind: "login" | "api_key" | "note";
  readonly fields?: Record<string, string>;
  readonly provider?: string;
  readonly account?: string;
  readonly signal?: AbortSignal;
}

export interface VaultFetchParams {
  readonly credentialId: string;
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly provider?: string;
  readonly account?: string;
  readonly signal?: AbortSignal;
}

export interface VaultFetchResult {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
  readonly truncated?: boolean;
}

export interface VaultRevealParams {
  readonly ref: string;
  readonly field?: string;
  readonly approvalId?: string;
  readonly reason: string;
  readonly provider?: string;
  readonly account?: string;
  readonly signal?: AbortSignal;
}

export type VaultRevealResult =
  | { readonly status: "approval_pending"; readonly approvalId: string; readonly approvalUrl: string }
  | { readonly status: "revealed"; readonly value: string }
  | { readonly status: "denied"; readonly code?: string; readonly message?: string };

export interface VaultProviderStatus {
  readonly available: boolean;
  readonly unlocked: boolean;
  readonly reason?: string;
}

export interface VaultUnlockResult {
  readonly unlocked: true;
  readonly expiresAt?: number;
  readonly sessionToken?: string;
}

/**
 * Pluggable broker-side vault provider contract.
 * All secret material stays strictly inside the privileged broker process.
 */
export interface VaultProvider {
  readonly id: VaultProviderId;
  status?(options?: { readonly account?: string; readonly signal?: AbortSignal }): Promise<VaultProviderStatus>;
  unlock?(options?: { readonly account?: string; readonly signal?: AbortSignal }): Promise<VaultUnlockResult>;
  list(filter?: VaultListFilter): Promise<VaultEntrySummary[]>;
  cards?(options?: { readonly account?: string; readonly signal?: AbortSignal }): Promise<VaultCardSummary[]>;
  resolveLoginSecret(
    credentialId: string,
    topOrigin: string,
    options?: VaultLoginResolveOptions,
  ): Promise<VaultLoginSecret | null>;
  resolveOtpSecret?(
    sourceId: string | undefined,
    topOrigin: string,
    options?: VaultOtpResolveOptions,
  ): Promise<{ code: string } | null>;
  resolveCardSecret?(cardId: string, approvalId: string): Promise<VaultCardSecret | null>;
  requestApproval?(request: VaultApprovalRequest): Promise<VaultApprovalDecision>;
  capture?(
    params: VaultCaptureParams,
  ): Promise<{ entryId: string; stored: true; provider?: VaultProviderId }>;
  fetch?(params: VaultFetchParams): Promise<VaultFetchResult>;
  reveal?(params: VaultRevealParams): Promise<VaultRevealResult>;
  cleanup?(): void;
}

export interface CommandRunOptions {
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly notFound?: boolean;
  readonly timedOut?: boolean;
  readonly aborted?: boolean;
}

export type CommandRunner = (
  command: string,
  options: CommandRunOptions,
) => Promise<CommandRunResult>;

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const MAX_COMMAND_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Safe subprocess runner built on `child_process.execFile` with `shell: false`
 * (zero shell interpolation), explicit timeout, stdin piping, and AbortSignal support.
 */
export const execFileCommandRunner: CommandRunner = (command, options) => {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: -1,
      stdout: "",
      stderr: "aborted",
      aborted: true,
    });
  }

  return new Promise<CommandRunResult>((resolve) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    let settled = false;
    let aborted = false;

    const child = execFile(
      command,
      [...options.args],
      {
        shell: false,
        encoding: "utf8",
        maxBuffer: MAX_COMMAND_BUFFER_BYTES,
        timeout: timeoutMs,
        env: options.env ?? process.env,
      },
      (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        const out = typeof stdout === "string" ? stdout : "";
        const errText = typeof stderr === "string" ? stderr : "";
        if (aborted) {
          resolve({ exitCode: -1, stdout: out, stderr: errText, aborted: true });
          return;
        }
        if (error === null) {
          resolve({ exitCode: 0, stdout: out, stderr: errText });
          return;
        }
        const errWithMeta = error as NodeJS.ErrnoException & {
          code?: string | number;
          killed?: boolean;
          signal?: string | null;
        };
        if (errWithMeta.code === "ENOENT") {
          resolve({ exitCode: 127, stdout: out, stderr: errText || "ENOENT", notFound: true });
          return;
        }
        if (errWithMeta.killed === true && errWithMeta.signal === "SIGTERM") {
          resolve({ exitCode: -1, stdout: out, stderr: errText, timedOut: true });
          return;
        }
        const exitCode = typeof errWithMeta.code === "number" ? errWithMeta.code : 1;
        resolve({ exitCode, stdout: out, stderr: errText || error.message });
      },
    );

    const onAbort = (): void => {
      aborted = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failures on already-exited child.
      }
      if (!settled) {
        settled = true;
        cleanupAbort();
        resolve({ exitCode: -1, stdout: "", stderr: "aborted", aborted: true });
      }
    };

    const cleanupAbort = (): void => {
      options.signal?.removeEventListener("abort", onAbort);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // Prevent unhandled EPIPE if child exits before consuming stdin.
      });
      child.stdin.end(options.stdin, "utf8");
    }
  });
};

/** Reject control characters or null bytes in CLI selector arguments. */
export function assertSafeCliArg(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /[\0\r\n]/.test(trimmed)) {
    throw new BrokerRefusal("invalid_arguments", `Invalid ${label} argument`);
  }
  return trimmed;
}
