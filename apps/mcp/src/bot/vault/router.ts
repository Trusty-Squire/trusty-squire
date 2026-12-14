import type { CeremonyGate } from "../broker/ceremony-gate.js";
import type { CeremonyJournal } from "../broker/ceremony-journal.js";
import { captureHostHints } from "./capture-hosts.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { normalizeCaptureLabel } from "../broker/protocol.js";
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
  assertValidVaultSelectors,
  assertVaultProviderId,
  resolveTargetProvider,
  type VaultCaptureParams,
  type VaultCaptureResult,
  type VaultEnrollTotpParams,
  type VaultEnrollTotpResult,
  type VaultFetchParams,
  type VaultFetchResult,
  type VaultListFilter,
  type VaultLoginResolveOptions,
  type VaultOtpResolution,
  type VaultOtpResolveOptions,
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
  /** Optional durable WAL journal for persisting capture operationId idempotency across restarts. */
  readonly journal?: CeremonyJournal;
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
  private readonly journal?: CeremonyJournal;
  private readonly ownUnlockCoordinator: boolean;
  private readonly fetchPolicyError?: BrokerRefusal;
  private readonly committedCaptureOps = new Map<
    string,
    { entryId: string; stored: true; provider: VaultProviderId; paramsFingerprint?: string }
  >();
  private readonly createOnlyNameIndex = new Map<string, string>();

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
    if (options.journal !== undefined) {
      this.journal = options.journal;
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

  assertProviderAvailable(provider: VaultProviderId): void {
    this.getProviderById(provider);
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
    options?: VaultOtpResolveOptions,
  ): Promise<VaultOtpResolution> {
    const adapter = this.pickProvider({
      provider: options?.provider,
      ref: sourceId,
      account: options?.account,
      fallbackDefault: this.defaultProvider,
    });
    if (adapter.resolveOtpSecret === undefined) {
      throw new BrokerRefusal(
        "vault_otp_not_supported",
        `vault.otp is not supported by vault provider "${adapter.id}"`,
      );
    }
    const otp = await adapter.resolveOtpSecret(sourceId, topOrigin, options);
    if (otp !== null && "code" in otp && otp.code.length > 0) {
      this.ceremonyGate?.registerSecretMarker(otp.code);
    }
    return otp;
  }

  async enrollTotp(params: VaultEnrollTotpParams): Promise<VaultEnrollTotpResult> {
    const rawSecret = params.secret;
    const trimmed = rawSecret.trim();
    if (trimmed.length > 0) {
      this.ceremonyGate?.registerSecretMarker(rawSecret);
      if (trimmed !== rawSecret) this.ceremonyGate?.registerSecretMarker(trimmed);
      if (trimmed.toLowerCase().startsWith("otpauth://")) {
        try {
          const parsedUri = new URL(trimmed);
          const seedParam = parsedUri.searchParams.get("secret")?.trim();
          if (seedParam && seedParam.length > 0) {
            this.ceremonyGate?.registerSecretMarker(seedParam);
          }
        } catch {
          // Malformed URI; raw string already registered.
        }
      }
    }
    const adapter = this.pickProvider({
      provider: params.provider,
      ref: params.reference ?? params.sourceId,
      account: params.account,
      fallbackDefault: this.defaultProvider,
    });
    if (adapter.enrollTotp === undefined) {
      throw new BrokerRefusal(
        "vault_enroll_totp_not_supported",
        `vault.enrollTotp is not supported by vault provider "${adapter.id}"`,
      );
    }
    const res = await adapter.enrollTotp(params);
    return {
      ...res,
      provider: res.provider ?? adapter.id,
    };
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

  async reconcileCapture(
    operationId: string,
    options?: { readonly provider?: string; readonly account?: string; readonly signal?: AbortSignal },
  ): Promise<{ entryId: string; stored: true; provider?: VaultProviderId } | null> {
    const adapter = this.pickProvider({ provider: options?.provider, account: options?.account });
    const opKey = JSON.stringify(["router_op", adapter.id, options?.account ?? "", operationId]);
    const cached = this.committedCaptureOps.get(opKey);
    if (cached !== undefined) return cached;
    const durable = this.journal?.getCaptureOperation(opKey);
    if (durable !== undefined && durable !== null && durable.status === "committed" && durable.entryId !== null) {
      const entry = {
        entryId: durable.entryId,
        stored: true as const,
        provider: adapter.id,
      };
      this.committedCaptureOps.set(opKey, entry);
      return entry;
    }
    if (adapter.reconcileCapture !== undefined) {
      const reconciled = await adapter.reconcileCapture(operationId, options);
      if (reconciled !== null) {
        const entry = {
          entryId: reconciled.entryId,
          stored: true as const,
          provider: reconciled.provider ?? adapter.id,
        };
        this.committedCaptureOps.set(opKey, entry);
        this.journal?.upsertCaptureOperation({
          opScopeKey: opKey,
          operationId,
          nameScopeKey: durable?.nameScopeKey ?? opKey,
          status: "committed",
          entryId: entry.entryId,
          destination: entry.provider,
          fieldNames: durable?.fieldNames ?? [],
          origin: durable?.origin ?? "",
        });
        return entry;
      }
    }
    return null;
  }

  async capture(params: VaultCaptureParams): Promise<VaultCaptureResult> {
    const adapter = this.pickProvider({ provider: params.provider, account: params.account });
    if (adapter.capture === undefined) {
      throw new BrokerRefusal(
        "vault_capture_not_configured",
        `Vault provider "${adapter.id}" does not support vault.capture`,
      );
    }
    const opKey =
      params.operationId !== undefined
        ? JSON.stringify(["router_op", adapter.id, params.account ?? "", params.operationId])
        : undefined;
    // Omitted and "default" labels share the original (label-free) key shape.
    const captureLabel = normalizeCaptureLabel(params.label);
    const nameKey = JSON.stringify([
      "router_name",
      adapter.id,
      params.account ?? "",
      params.origin,
      params.kind,
      params.name,
      ...(captureLabel !== undefined ? [captureLabel] : []),
    ]);
    const hints = captureHostHints(params.origin, params.kind, params.apiHosts);
    const paramsFingerprint = JSON.stringify({
      ...hints,
      destination: JSON.stringify(["router", adapter.id, params.account ?? ""]),
      origin: params.origin,
      kind: params.kind,
      name: params.name,
      ...(captureLabel !== undefined ? { label: captureLabel } : {}),
      ...(params.authShape !== undefined ? { authShape: params.authShape } : {}),
    });
    let reservedAmbiguous = false;
    if (opKey !== undefined && params.operationId !== undefined && this.journal !== undefined) {
      const res = this.journal.reserveCaptureOperation({
        opScopeKey: opKey,
        operationId: params.operationId,
        nameScopeKey: nameKey,
        destination: adapter.id,
        fieldNames: Object.keys(params.fields ?? {}),
        origin: params.origin,
        paramsFingerprint,
      });
      if (res.outcome === "parameter_mismatch") {
        throw new BrokerRefusal(
          "operation_parameter_mismatch",
          `Capture operation "${params.operationId}" was previously recorded with different parameters`,
        );
      }
      if (res.outcome === "name_collision" && params.createOnly === true) {
        throw new BrokerRefusal(
          "credential_already_exists",
          `Create-only capture refused: credential "${params.name}" already exists for ${params.origin}`,
        );
      }
      if (res.outcome === "committed" && res.record.entryId !== null) {
        const entry = {
          entryId: res.record.entryId,
          stored: true as const,
          provider: adapter.id,
          paramsFingerprint,
        };
        this.committedCaptureOps.set(opKey, entry);
        return { entryId: entry.entryId, stored: true, provider: entry.provider, created: false };
      }
      if (res.outcome === "in_flight") {
        throw new BrokerRefusal(
          "capture_in_flight",
          `Capture operation "${params.operationId}" is already in flight`,
        );
      }
      if (res.outcome === "ambiguous") {
        reservedAmbiguous = true;
      }
    }
    if (opKey !== undefined) {
      const existingOp = this.committedCaptureOps.get(opKey);
      if (existingOp !== undefined) {
        if (
          existingOp.paramsFingerprint !== undefined &&
          existingOp.paramsFingerprint !== paramsFingerprint
        ) {
          throw new BrokerRefusal(
            "operation_parameter_mismatch",
            `Capture operation "${params.operationId}" was previously recorded with different parameters`,
          );
        }
        return {
          entryId: existingOp.entryId,
          stored: true,
          ...(existingOp.provider !== undefined ? { provider: existingOp.provider } : {}),
          created: false,
        };
      }
      // Only reconcile by operationId when a matching prior reservation (with verified
      // paramsFingerprint) already exists; never attach an unrelated old provider receipt
      // to a fresh capture intent.
      if (reservedAmbiguous && adapter.reconcileCapture !== undefined) {
        let reconciled: { entryId: string; stored: true; provider?: VaultProviderId } | null;
        try {
          reconciled = await adapter.reconcileCapture(params.operationId!, {
            ...(params.provider !== undefined ? { provider: params.provider } : {}),
            ...(params.account !== undefined ? { account: params.account } : {}),
            ...(params.signal !== undefined ? { signal: params.signal } : {}),
          });
        } catch (err) {
          if (!reservedAmbiguous) {
            this.journal?.deleteCaptureOperation(opKey);
          }
          throw err;
        }
        if (reconciled !== null) {
          const entry = {
            entryId: reconciled.entryId,
            stored: true as const,
            provider: reconciled.provider ?? adapter.id,
            paramsFingerprint,
          };
          this.committedCaptureOps.set(opKey, entry);
          this.journal?.upsertCaptureOperation({
            opScopeKey: opKey,
            operationId: params.operationId!,
            nameScopeKey: nameKey,
            status: "committed",
            entryId: entry.entryId,
            destination: entry.provider,
            fieldNames: Object.keys(params.fields ?? {}),
            origin: params.origin,
            paramsFingerprint,
          });
          return { ...entry, created: false };
        }
      }
      if (reservedAmbiguous) {
        throw new BrokerRefusal(
          "outcome_unknown",
          `Capture operation "${params.operationId}" remains ambiguous until reconciled`,
        );
      }
    }
    if (params.createOnly === true) {
      const existingOwner = this.createOnlyNameIndex.get(nameKey);
      if (existingOwner !== undefined && existingOwner !== (params.operationId ?? "")) {
        throw new BrokerRefusal(
          "credential_already_exists",
          `Create-only capture refused: credential "${params.name}" already exists for ${params.origin}`,
        );
      }
    }
    if (opKey !== undefined && params.operationId !== undefined && this.journal === undefined) {
      // No SQLite journal: nothing to upsert here.
    }
    let stored: VaultCaptureResult;
    try {
      stored = await adapter.capture({ ...params, ...hints });
    } catch (err) {
      if (opKey !== undefined && params.operationId !== undefined) {
        if (err instanceof BrokerRefusal && err.code === "credential_already_exists") {
          this.journal?.deleteCaptureOperation(opKey);
        } else {
          this.journal?.upsertCaptureOperation({
            opScopeKey: opKey,
            operationId: params.operationId,
            nameScopeKey: nameKey,
            status: "ambiguous",
            entryId: null,
            destination: adapter.id,
            fieldNames: Object.keys(params.fields ?? {}),
            origin: params.origin,
          });
        }
      }
      throw err;
    }
    const result = {
      ...stored,
      provider: stored.provider ?? adapter.id,
      created: stored.created ?? true,
    };
    if (opKey !== undefined && params.operationId !== undefined) {
      this.committedCaptureOps.set(opKey, {
        entryId: result.entryId,
        stored: true,
        provider: result.provider,
        paramsFingerprint,
      });
      this.journal?.upsertCaptureOperation({
        opScopeKey: opKey,
        operationId: params.operationId,
        nameScopeKey: nameKey,
        status: "committed",
        entryId: result.entryId,
        destination: result.provider,
        fieldNames: Object.keys(params.fields ?? {}),
        origin: params.origin,
      });
    }
    if (params.createOnly === true) {
      this.createOnlyNameIndex.set(nameKey, params.operationId ?? result.entryId);
    }
    return result;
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
