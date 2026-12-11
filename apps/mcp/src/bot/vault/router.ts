import type { CeremonyGate } from "../broker/ceremony-gate.js";
import { BrokerRefusal } from "../broker/refusal.js";
import type {
  ReplVaultProvider,
  VaultApprovalDecision,
  VaultApprovalRequest,
  VaultCardSecret,
  VaultCardSummary,
  VaultEntrySummary,
  VaultLoginSecret,
  VaultOtpResolveContext,
  VaultOtpSecret,
} from "../repl/broker-bridge.js";
import {
  assertValidVaultSelectors,
  assertVaultProviderId,
  resolveTargetProvider,
  type VaultCaptureParams,
  type VaultFetchParams,
  type VaultFetchResult,
  type VaultListFilter,
  type VaultLoginResolveOptions,
  type VaultProvider,
  type VaultProviderId,
  type VaultRevealParams,
  type VaultRevealResult,
} from "./types.js";
import type { UnlockCoordinator } from "./unlock.js";

export interface VaultProviderRouterOptions {
  readonly providers: Partial<Record<VaultProviderId, VaultProvider>>;
  readonly defaultProvider?: VaultProviderId;
  /** Provider owning payment cards and implicit payment approvals (defaults to `"squire"`). */
  readonly paymentProvider?: VaultProviderId;
  readonly unlockCoordinator?: UnlockCoordinator;
  readonly ceremonyGate?: CeremonyGate;
  /**
   * Whether `cleanup()` should also clear `unlockCoordinator` (default `false`
   * when a broker shares one coordinator across sessions).
   */
  readonly ownUnlockCoordinator?: boolean;
  /** Optional deferred broker fetch-policy config error surfaced strictly on `vault.fetch()`. */
  readonly fetchPolicyError?: BrokerRefusal;
}

/**
 * Broker-side pluggable `VaultProvider` router implementing `ReplVaultProvider`.
 *
 * Enforces strict explicit routing by `provider` parameter or reference scheme
 * (`vault://` -> squire, `op://` -> 1password, `bw://` -> bitwarden) and NEVER
 * silently falls back across providers or accounts on unlock denial, locked
 * state, or provider unavailability.
 *
 * Payment operations (`cards`, `resolveCardSecret`, and implicit `kind: "payment"`
 * approvals) remain pinned to `paymentProvider` (`"squire"` by default) even when
 * `defaultProvider` is configured to a local 3rd-party credential provider.
 */
export class VaultProviderRouter implements ReplVaultProvider {
  private readonly providers: Partial<Record<VaultProviderId, VaultProvider>>;
  private readonly defaultProvider: VaultProviderId;
  private readonly paymentProvider: VaultProviderId;
  private readonly unlockCoordinator?: UnlockCoordinator;
  private readonly ceremonyGate?: CeremonyGate;
  private readonly ownUnlockCoordinator: boolean;
  private readonly fetchPolicyError?: BrokerRefusal;

  constructor(options: VaultProviderRouterOptions) {
    this.providers = { ...options.providers };
    this.defaultProvider = options.defaultProvider ?? "squire";
    this.paymentProvider = options.paymentProvider ?? "squire";
    if (options.unlockCoordinator !== undefined) {
      this.unlockCoordinator = options.unlockCoordinator;
    }
    if (options.ceremonyGate !== undefined) {
      this.ceremonyGate = options.ceremonyGate;
    }
    this.ownUnlockCoordinator = options.ownUnlockCoordinator === true;
    if (options.fetchPolicyError !== undefined) {
      this.fetchPolicyError = options.fetchPolicyError;
    }
  }

  getDefaultProvider(): VaultProviderId {
    return this.defaultProvider;
  }

  getPaymentProvider(): VaultProviderId {
    return this.paymentProvider;
  }

  getRegisteredProviders(): VaultProviderId[] {
    return Object.keys(this.providers) as VaultProviderId[];
  }

  private getProviderById(targetId: VaultProviderId): VaultProvider {
    const adapter = this.providers[targetId];
    if (adapter === undefined) {
      throw new BrokerRefusal(
        "provider_unavailable",
        `Vault provider "${targetId}" is not configured on this broker`,
      );
    }
    return adapter;
  }

  private pickProvider(params: {
    readonly provider?: string | undefined;
    readonly ref?: string | undefined;
    readonly account?: string | undefined;
    readonly fallbackDefault?: VaultProviderId;
  }): VaultProvider {
    const targetId = resolveTargetProvider({
      provider: params.provider,
      ref: params.ref,
      defaultProvider: params.fallbackDefault ?? this.defaultProvider,
    });
    assertValidVaultSelectors(targetId, {
      ref: params.ref,
      account: params.account,
    });
    return this.getProviderById(targetId);
  }

  async list(filter?: VaultListFilter): Promise<VaultEntrySummary[]> {
    const targetId =
      filter?.provider !== undefined
        ? assertVaultProviderId(filter.provider)
        : this.defaultProvider;
    assertValidVaultSelectors(targetId, { account: filter?.account });
    const adapter = this.getProviderById(targetId);
    const items = await adapter.list(filter);
    return items.map((item) => ({
      ...item,
      provider: item.provider ?? adapter.id,
    }));
  }

  async cards(): Promise<VaultCardSummary[]> {
    const adapter = this.getProviderById(this.paymentProvider);
    if (adapter.cards === undefined) return [];
    return await adapter.cards();
  }

  async resolveLoginSecret(
    credentialId: string,
    topOrigin: string,
    options?: VaultLoginResolveOptions,
  ): Promise<VaultLoginSecret | null> {
    const adapter = this.pickProvider({
      provider: options?.provider,
      ref: credentialId,
      account: options?.account,
    });
    const secret = await adapter.resolveLoginSecret(credentialId, topOrigin, options);
    if (secret !== null && secret.password.length > 0) {
      this.ceremonyGate?.registerSecretMarker(secret.password);
    }
    return secret;
  }

  async resolveOtpSecret(
    sourceId: string | undefined,
    topOrigin: string,
    context?: VaultOtpResolveContext,
  ): Promise<VaultOtpSecret | null> {
    const adapter = this.pickProvider({
      ref: sourceId,
      fallbackDefault: this.paymentProvider,
    });
    if (adapter.resolveOtpSecret === undefined) {
      throw new BrokerRefusal(
        "vault_otp_not_supported",
        `vault.otp is not supported by vault provider "${adapter.id}"`,
      );
    }
    const otp = await adapter.resolveOtpSecret(sourceId, topOrigin, context);
    if (otp !== null && otp.code.length > 0) {
      this.ceremonyGate?.registerSecretMarker(otp.code);
    }
    return otp;
  }

  async resolveCardSecret(cardId: string, approvalId: string): Promise<VaultCardSecret | null> {
    const adapter = this.getProviderById(this.paymentProvider);
    if (adapter.resolveCardSecret === undefined) return null;
    return await adapter.resolveCardSecret(cardId, approvalId);
  }

  async requestApproval(request: VaultApprovalRequest): Promise<VaultApprovalDecision> {
    const adapter = this.pickProvider({
      provider: request.provider,
      account: request.account,
      fallbackDefault:
        request.kind === "payment" || request.kind === "otp"
          ? this.paymentProvider
          : this.defaultProvider,
    });
    if (adapter.requestApproval === undefined) {
      throw new BrokerRefusal(
        "approval_kind_not_supported",
        `Vault provider "${adapter.id}" does not support ${request.kind} approvals`,
      );
    }
    return await adapter.requestApproval(request);
  }

  async capture(
    params: VaultCaptureParams,
  ): Promise<{ entryId: string; stored: true; provider?: VaultProviderId }> {
    const adapter = this.pickProvider({ provider: params.provider, account: params.account });
    if (adapter.capture === undefined) {
      throw new BrokerRefusal(
        "vault_capture_not_configured",
        `Vault provider "${adapter.id}" does not support vault.capture`,
      );
    }
    const stored = await adapter.capture(params);
    return {
      ...stored,
      provider: stored.provider ?? adapter.id,
    };
  }

  async fetch(params: VaultFetchParams): Promise<VaultFetchResult> {
    if (this.fetchPolicyError !== undefined) {
      throw this.fetchPolicyError;
    }
    const adapter = this.pickProvider({
      provider: params.provider,
      ref: params.credentialId,
      account: params.account,
    });
    if (adapter.fetch === undefined) {
      throw new BrokerRefusal(
        "vault_fetch_not_configured",
        `Vault provider "${adapter.id}" does not support vault.fetch`,
      );
    }
    return await adapter.fetch(params);
  }

  async reveal(params: VaultRevealParams): Promise<VaultRevealResult> {
    const adapter = this.pickProvider({
      provider: params.provider,
      ref: params.ref,
      account: params.account,
    });
    if (adapter.reveal === undefined) {
      throw new BrokerRefusal(
        "reveal_requires_approval",
        `Direct secret reveal is unavailable for vault provider "${adapter.id}" without explicit human approval`,
      );
    }
    return await adapter.reveal(params);
  }

  cleanup(): void {
    for (const adapter of Object.values(this.providers)) {
      adapter?.cleanup?.();
    }
    if (this.ownUnlockCoordinator) {
      this.unlockCoordinator?.clear();
    }
  }
}
