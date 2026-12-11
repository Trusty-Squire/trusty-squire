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
} from "../repl/broker-bridge.js";
import {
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
  readonly unlockCoordinator?: UnlockCoordinator;
  readonly ceremonyGate?: CeremonyGate;
  /**
   * Whether `cleanup()` should also clear `unlockCoordinator` (default `false`
   * when a broker shares one coordinator across sessions).
   */
  readonly ownUnlockCoordinator?: boolean;
}

/**
 * Broker-side pluggable `VaultProvider` router implementing `ReplVaultProvider`.
 *
 * Enforces strict explicit routing by `provider` parameter or reference scheme
 * (`vault://` -> squire, `op://` -> 1password, `keychain://` -> keychain,
 * `bw://` -> bitwarden) and NEVER silently falls back across providers or
 * accounts on unlock denial, locked state, or provider unavailability.
 */
export class VaultProviderRouter implements ReplVaultProvider {
  private readonly providers: Partial<Record<VaultProviderId, VaultProvider>>;
  private readonly defaultProvider: VaultProviderId;
  private readonly unlockCoordinator?: UnlockCoordinator;
  private readonly ceremonyGate?: CeremonyGate;
  private readonly ownUnlockCoordinator: boolean;

  constructor(options: VaultProviderRouterOptions) {
    this.providers = { ...options.providers };
    this.defaultProvider = options.defaultProvider ?? "squire";
    if (options.unlockCoordinator !== undefined) {
      this.unlockCoordinator = options.unlockCoordinator;
    }
    if (options.ceremonyGate !== undefined) {
      this.ceremonyGate = options.ceremonyGate;
    }
    this.ownUnlockCoordinator = options.ownUnlockCoordinator === true;
  }

  getDefaultProvider(): VaultProviderId {
    return this.defaultProvider;
  }

  getRegisteredProviders(): VaultProviderId[] {
    return Object.keys(this.providers) as VaultProviderId[];
  }

  private pickProvider(params: {
    readonly provider?: string | undefined;
    readonly ref?: string | undefined;
  }): VaultProvider {
    const targetId = resolveTargetProvider({
      provider: params.provider,
      ref: params.ref,
      defaultProvider: this.defaultProvider,
    });
    const adapter = this.providers[targetId];
    if (adapter === undefined) {
      throw new BrokerRefusal(
        "provider_unavailable",
        `Vault provider "${targetId}" is not configured on this broker`,
      );
    }
    return adapter;
  }

  async list(filter?: VaultListFilter): Promise<VaultEntrySummary[]> {
    const targetId =
      filter?.provider !== undefined
        ? assertVaultProviderId(filter.provider)
        : this.defaultProvider;
    const adapter = this.providers[targetId];
    if (adapter === undefined) {
      throw new BrokerRefusal(
        "provider_unavailable",
        `Vault provider "${targetId}" is not configured on this broker`,
      );
    }
    const items = await adapter.list(filter);
    return items.map((item) => ({
      ...item,
      provider: item.provider ?? adapter.id,
    }));
  }

  async cards(): Promise<VaultCardSummary[]> {
    const adapter = this.pickProvider({});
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
  ): Promise<{ code: string } | null> {
    const adapter = this.pickProvider({
      ref: sourceId,
    });
    if (adapter.resolveOtpSecret === undefined) {
      throw new BrokerRefusal(
        "vault_otp_not_supported",
        `vault.otp is not supported by vault provider "${adapter.id}"`,
      );
    }
    const otp = await adapter.resolveOtpSecret(sourceId, topOrigin);
    if (otp !== null && otp.code.length > 0) {
      this.ceremonyGate?.registerSecretMarker(otp.code);
    }
    return otp;
  }

  async resolveCardSecret(cardId: string, approvalId: string): Promise<VaultCardSecret | null> {
    const adapter = this.pickProvider({});
    if (adapter.resolveCardSecret === undefined) return null;
    return await adapter.resolveCardSecret(cardId, approvalId);
  }

  async requestApproval(request: VaultApprovalRequest): Promise<VaultApprovalDecision> {
    const adapter = this.pickProvider({ provider: request.provider });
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
    const adapter = this.pickProvider({ provider: params.provider });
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
    const adapter = this.pickProvider({
      provider: params.provider,
      ref: params.credentialId,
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
