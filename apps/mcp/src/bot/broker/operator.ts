import { randomUUID } from "node:crypto";
import { brokerNotifier } from "./transport.js";
import {
  brokerBrowserCustody,
  type BrokerBrowserCustody,
  type ExternalBrowserCellHandle,
} from "./custody.js";
import { z } from "zod";
import {
  ApiCallError,
  ApiClient,
  parseAccountPreferencesResponse,
  type ApiClientConfig,
} from "../../api-client.js";
import { setServingAccountId } from "../../session-guard.js";
import { BrokerAuthority, type BrokerPrincipal } from "./authority.js";
import type { CeremonyGate } from "./ceremony-gate.js";
import { CeremonyJournal } from "./ceremony-journal.js";
import { BrokerRefusal } from "./refusal.js";
import {
  assertProfileAccountBinding,
  DEFAULT_EPHEMERAL_IDLE_TTL_MS,
  MAX_EPHEMERAL_IDLE_TTL_MS,
  MultiProfileBrokerCustody,
} from "./runtime.js";
import type { BrokerTransportPort } from "./transport.js";
import { namedTunnelConfig } from "../xvfb-display.js";
import { normalizeProfileSelection, resolveDefaultProfileDir } from "../profile-path.js";
import { currentProfileDir, profilePathIdentity, resolveNamedProfileDir } from "../profile.js";
import type { ProxySettings } from "../browser-process-runtime.js";
import { parseEnvProxyOverride, proxySettingsToUrl, validateProxyUrl } from "../proxy-url.js";
import {
  buildProfileProviderIdentities,
  readProfileSignInRecord,
  resolveDefaultDurableProfile,
  type ProfileSummary,
} from "../provider-identity.js";
import {
  selectGoogleProfileAccount,
  type GoogleProfileIdentity,
  type GoogleProfileLookup,
} from "../google-profile-identity.js";
import { attachOperatorRequestAbort, withOperatorRequestContext } from "../request-cancellation.js";
import type { GmailVerificationReader } from "../gmail-verification.js";
import {
  canonicalProxyKey,
  createSquirewrightLiveShareProvider,
  peekStickyProxyForProfile,
  resolveDriverBackendKind,
  ShareGateway,
  SquirewrightDriver,
  SquirewrightSessionView,
  type DriverBackendKind,
  type OpaqueContextId,
  type OpaquePageInfo,
  type ReplDriverBackend,
  type ShareRelayAuth,
  type SquirewrightLaunchOptions,
  type SquirewrightShareTunnelFactory,
  type CaptchaVisionSolver,
  type Tier1CaptchaOptions,
} from "../driver/index.js";
import { CookieFlushHoldTracker, loadCookieJournal, saveCookieJournal } from "../cookie-journal.js";
import { BrokerTakeoverCoordinator } from "./takeover-coordinator.js";
import type { LocalCaptchaVisionChallenge } from "../driver/types.js";
import {
  ReplBrokerBridge,
  scrubCaptchaVisionChallenge,
  type ReplLiveShareProvider,
  type ReplVaultProvider,
} from "../repl/broker-bridge.js";
import { replRpcMethodSchema } from "../repl/protocol.js";
import {
  LocalVaultFetchPolicy,
  UnlockCoordinator,
  VaultProviderRouter,
  brokerVaultFetchPolicyPath,
  createBitwardenVaultProvider,
  createOnePasswordVaultProvider,
  createSquireVaultProvider,
  hostAllowedByCredential,
  loadBrokerVaultFetchPolicyConfig,
  selectLoginBrowserFillFields,
  type CallerCaptureSink,
  type CardReleaseOverrides,
  type VaultFetchPolicyConfig,
  type VaultProvider,
  type VaultProviderId,
  type VaultRevealApprover,
  type VaultUnlockPromptHook,
} from "../vault/index.js";
import {
  BROKER_CAPABILITIES,
  normalizeAllowedCookieOrigins,
  type BrokerAccount,
  type BrokerRpcResponse,
  type CloseResult,
  type HandoffResult,
  type OpenResult,
  type ResumeResult,
  type SessionCaptureDestination,
} from "./protocol.js";

export {
  brokerVaultFetchPolicyPath,
  hostAllowedByCredential,
  selectLoginBrowserFillFields,
  type CardReleaseOverrides,
};

const sessionCaptureDestinationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("vault"),
      provider: z.enum(["squire", "1password", "bitwarden"]),
      account: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("caller_sink"),
      sinkId: z.string().optional(),
    })
    .strict(),
]);

const openSchema = z
  .object({
    serviceUrl: z.string().min(1),
    deliverCredentials: z.literal(true).optional(),
    format: z.enum(["compact", "full"]).optional(),
    proxy: z.string().optional(),
    profile: z.string().optional(),
    ephemeral: z.boolean().optional(),
    ephemeralIdleTtlMs: z.number().int().min(1).max(MAX_EPHEMERAL_IDLE_TTL_MS).optional(),
    background: z.boolean().optional(),
    callerHasDisplay: z.boolean().optional(),
    initialObservation: z.literal("drive").optional(),
    repl: z.boolean().optional(),
    captureDestination: sessionCaptureDestinationSchema.optional(),
    restrictedObserve: z.boolean().optional(),
    allowedCookieOrigins: z.array(z.string().min(1)).max(64).optional(),
    ceremony: z.boolean().optional(),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
        machineToken: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

const closeSchema = z
  .object({
    sessionId: z.string().min(1),
    args: z.record(z.unknown()).optional(),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
        machineToken: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

const rpcWireSchema = z
  .object({
    rpcVersion: z.literal(1),
    sessionId: z.string().min(1).optional(),
    method: replRpcMethodSchema,
    params: z.record(z.unknown()),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
        machineToken: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

const handoffWireSchema = z
  .object({
    sessionId: z.string().min(1),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
        machineToken: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

const resumeWireSchema = z
  .object({
    sessionId: z.string().min(1),
    resumeToken: z.string().min(1).optional(),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
        machineToken: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

const SESSIONLESS_STUB_DRIVER: ReplDriverBackend = {
  listPages: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  currentPage: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  newPage: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  closePage: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  navigate: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  click: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  type: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  select: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  press: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  scroll: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  screenshot: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  observe: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  listFrames: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  resolveFrameInfo: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  evaluate: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
  evaluateInFrame: async () => {
    throw new BrokerRefusal("stale_lease", "A browser session is required for page operations");
  },
};

function safeOriginFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

const EXTERNAL_REVEAL_SCHEME: Record<"1password" | "bitwarden", string> = {
  "1password": "op://",
  bitwarden: "bw://",
};

function canonicalExternalRevealRef(provider: "1password" | "bitwarden", ref: string): string {
  const trimmed = ref.trim();
  const scheme = EXTERNAL_REVEAL_SCHEME[provider];
  if (trimmed.toLowerCase().startsWith(scheme)) return trimmed;
  return `${scheme}${trimmed}`;
}

function expectedExternalRevealService(
  provider: "1password" | "bitwarden",
  account: string | undefined,
): string {
  const trimmed = account?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? `${provider}:${trimmed}` : provider;
}

function matchesExternalRevealBinding(
  approval: {
    readonly credential: { readonly reference: string; readonly service: string | null };
    readonly field: string | null;
  },
  provider: "1password" | "bitwarden",
  ref: string,
  account: string | undefined,
  field: string | undefined,
): boolean {
  const canonicalRef = canonicalExternalRevealRef(provider, ref);
  const expectedService = expectedExternalRevealService(provider, account);
  const expectedField = field ?? null;
  return (
    approval.credential.service === expectedService &&
    approval.credential.reference === canonicalRef &&
    approval.field === expectedField
  );
}

/**
 * Default passkey reveal approver for local 3rd-party vault providers, wired
 * directly into the same `/v1/vault/fetch-approvals` Vouchflow ceremony used by
 * Squire Cloud `vault.reveal`.
 */
function createApiVaultRevealApprover(getApi: () => ApiClient | null): VaultRevealApprover {
  return {
    requestApproval: async (context) => {
      if (context.provider === "squire") {
        throw new BrokerRefusal(
          "invalid_provider",
          "Squire Vault handles its own reveal approval flow directly",
        );
      }
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required to approve vault.reveal",
        );
      }
      const canonicalRef = canonicalExternalRevealRef(context.provider, context.ref);
      const trimmedAccount = context.account?.trim();
      try {
        const started = await api.createExternalCredentialFetchApproval({
          external_provider: context.provider,
          ...(trimmedAccount !== undefined && trimmedAccount.length > 0
            ? { external_account: trimmedAccount }
            : {}),
          reference: canonicalRef,
          ...(context.field !== undefined ? { field: context.field } : {}),
          reason: context.reason,
        });
        return {
          approvalId: started.approval_id,
          approvalUrl: started.approval_url,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "reveal_approval_failed", err.message);
        }
        throw err;
      }
    },
    verifyApproval: async (approvalId, context) => {
      if (context.provider === "squire") {
        return {
          approved: false,
          code: "invalid_provider",
          message: "Squire Vault handles its own reveal approval flow directly",
        };
      }
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required to verify vault.reveal approval",
        );
      }
      try {
        const approval = await api.getCredentialFetchApprovalStatus(approvalId);
        if (
          !matchesExternalRevealBinding(
            approval,
            context.provider,
            context.ref,
            context.account,
            context.field,
          )
        ) {
          return {
            approved: false,
            code: "approval_binding_mismatch",
            message:
              "Approval does not match the requested provider, account, credential, or field",
          };
        }
        if (approval.status === "pending") {
          return {
            approved: false,
            pending: true,
            approvalId: approval.approval_id,
            approvalUrl: approval.approval_url,
          };
        }
        if (approval.status === "approved") {
          return { approved: true };
        }
        if (approval.status === "consumed") {
          return {
            approved: false,
            code: "credential_fetch_already_delivered",
            message: "Reveal approval has already been consumed",
          };
        }
        return {
          approved: false,
          code: approval.error ?? `credential_fetch_${approval.status}`,
          message: `Reveal approval ended in status "${approval.status}"`,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          return {
            approved: false,
            code: err.code || "reveal_denied",
            message: err.message,
          };
        }
        throw err;
      }
    },
    consumeApproval: async (approvalId, context) => {
      if (context.provider === "squire") {
        return {
          approved: false,
          code: "invalid_provider",
          message: "Squire Vault handles its own reveal approval flow directly",
        };
      }
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required to consume vault.reveal approval",
        );
      }
      try {
        const approval = await api.getCredentialFetchApproval(approvalId);
        if (
          !matchesExternalRevealBinding(
            approval,
            context.provider,
            context.ref,
            context.account,
            context.field,
          )
        ) {
          return {
            approved: false,
            code: "approval_binding_mismatch",
            message:
              "Approval does not match the requested provider, account, credential, or field",
          };
        }
        if (approval.status === "pending") {
          return {
            approved: false,
            pending: true,
            approvalId: approval.approval_id,
            approvalUrl: approval.approval_url,
          };
        }
        if (approval.status === "consumed") {
          return { approved: true };
        }
        return {
          approved: false,
          code: approval.error ?? "reveal_denied",
          message: `Reveal approval ended in status "${approval.status}"`,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          return {
            approved: false,
            code: err.code || "reveal_denied",
            message: err.message,
          };
        }
        throw err;
      }
    },
  };
}

interface ReplBridgeEntry {
  principal: BrokerPrincipal;
  bridge: ReplBrokerBridge;
  captureDestination: SessionCaptureDestination;
  getAccountId: () => string | null;
  setAccountId: (accountId: string | null) => void;
  getTopOrigin: () => Promise<string | null>;
  setApi?: (api: ApiClient | null) => void;
  setRelayAuth?: (relayAuth: ShareRelayAuth | undefined) => void;
  cleanup?: () => void;
  ceremonyDriver?: SquirewrightDriver;
  ceremonySessionView?: SquirewrightSessionView;
  ceremonyProfileDir?: string;
}

function relayAuthFromAccount(
  account:
    | {
        agentSessionToken: string;
        apiBaseUrl: string;
        machineToken?: string | undefined;
      }
    | undefined,
): ShareRelayAuth | undefined {
  if (account === undefined) return undefined;
  return {
    kind: "session",
    agentSessionToken: account.agentSessionToken,
    ...(account.machineToken !== undefined && account.machineToken.length > 0
      ? { machineToken: account.machineToken }
      : {}),
    apiBase: account.apiBaseUrl,
  };
}

export function thirdPartyVaultsEnabled(env = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.TRUSTY_SQUIRE_THIRD_PARTY_VAULTS?.trim() ?? "");
}

/**
 * Squirewright-only broker owning per-profile Chrome custody, `rpcV1` REPL
 * bridges, pluggable vault providers, and internal connect ceremony tabs.
 */
export class OperatorBroker implements BrokerTransportPort {
  readonly authority: BrokerAuthority;
  private readonly ownedJournal?: CeremonyJournal;
  private readonly vaultUnlockCoordinator: UnlockCoordinator;
  private readonly ownsUnlockCoordinator: boolean;
  private readonly enableThirdPartyVaults: boolean;
  private readonly vaultFetchPolicy: LocalVaultFetchPolicy;
  private readonly vaultProviderFetchPolicies: Partial<
    Record<VaultProviderId, VaultFetchPolicyConfig>
  >;
  private readonly vaultFetchPolicyLoadError?: BrokerRefusal;
  private readonly apis = new Map<string, Map<string, ApiClient>>();
  private readonly observedAccountProxy = new Map<string, boolean>();
  private readonly observedAccountInboxOtp = new Map<
    string,
    { allowed: boolean; revision: number }
  >();
  private readonly replBridges = new Map<string, ReplBridgeEntry>();
  private readonly deferredTakeoverCleanups = new Map<string, (reason: string) => Promise<void>>();
  private shuttingDown = false;
  private readonly requestControllers = new Map<
    string,
    { principalId: string; controller: AbortController }
  >();
  private fallbackCustody: MultiProfileBrokerCustody | undefined;
  private readonly shareGateway: ShareGateway;
  private readonly takeoverCoordinator: BrokerTakeoverCoordinator;
  private readonly cookieFlushHold: CookieFlushHoldTracker;

  constructor(
    private readonly config: {
      registryBaseUrl: string;
      apiFactory?: (config: ApiClientConfig) => ApiClient;
      ceremonyJournalPath?: string;
      ceremonyJournal?: CeremonyJournal;
      ceremonyGate?: CeremonyGate;
      cardReleaseOverrides?: Partial<CardReleaseOverrides>;
      /** Optional tunnel factory override for `page.share` (defaults to the first-party `live.trustysquire.ai` WebSocket relay). */
      shareTunnelFactory?: SquirewrightShareTunnelFactory;
      /** Optional fixed base URL for zero-URL `{type:"handoff"}` viewer redirects (defaults to `TRUSTY_SQUIRE_WEB_URL` or `https://trustysquire.ai`). */
      handoffBaseUrl?: string;
      /** Optional override for the post-handback cookie flush hold duration in ms (default 30s). */
      cookieFlushHoldMs?: number;
      /** Optional custom profiles root dir used for named profile validation/resolution. */
      profilesRootDir?: string;
      /** Default vault provider when callers omit `provider` and pass bare credential IDs (default `"squire"`). */
      enableThirdPartyVaults?: boolean;
      defaultVaultProvider?: VaultProviderId;
      /** Optional shared unlock coordinator override for local 3rd-party vault adapters. */
      vaultUnlockCoordinator?: UnlockCoordinator;
      /** Optional unified `vault.fetch()` SSRF/destination policy override. */
      vaultFetchPolicy?: LocalVaultFetchPolicy;
      /** Optional default broker `vault.fetch()` route/method/redirect policy config. */
      vaultFetchPolicyConfig?: VaultFetchPolicyConfig;
      /** Optional per-provider `vault.fetch()` route/method policy overrides. */
      vaultProviderFetchPolicies?: Partial<Record<VaultProviderId, VaultFetchPolicyConfig>>;
      /** Optional JSON file path holding production `vault.fetch()` route rules. */
      vaultFetchPolicyPath?: string;
      /** Optional custom provider adapters merged into the broker's `VaultProviderRouter`. */
      vaultProviders?: Partial<Record<VaultProviderId, VaultProvider>>;
      /** Optional unlock prompt / foreground handback hook for interactive local vault unlocks. */
      onVaultUnlockPrompt?: VaultUnlockPromptHook;
      /** Optional broker-side reveal approval authority for local 3rd-party vault providers. */
      vaultRevealApprover?: VaultRevealApprover;
      /** Optional default durable Chrome profile dir for non-ephemeral Squirewright sessions (defaults to `currentProfileDir()`). */
      defaultProfileDir?: string;
      /** Driver backend (Squirewright-only). */
      driverBackend?: DriverBackendKind;
      /** Optional remote CDP endpoint for Squirewright (overrides `BOT_CDP_ENDPOINT`). */
      cdpEndpoint?: string;
      /** Optional egress geo prober override for proxied Squirewright launches. */
      squirewrightProbeEgressGeo?: SquirewrightLaunchOptions["probeEgressGeo"];
      /** Optional Tier-1 local CAPTCHA configuration for Squirewright sessions. */
      squirewrightCaptchaOptions?: Tier1CaptchaOptions;
      /**
       * Optional in-process vision solver for image-grid / text CAPTCHAs in
       * Squirewright sessions (max 2 waves, never called while screenshots are
       * blocked). Without it, challenges are surfaced to the caller instead.
       */
      captchaVisionSolver?: CaptchaVisionSolver;
      /** Optional headless override for Squirewright launches (e.g. headless CI testing headed-cell reuse). */
      squirewrightHeadless?: boolean;
      /** Optional origin overrides for broker-only Google/GitHub identity probing in tests. */
      providerIdentityOrigins?: {
        readonly gmailOrigin?: string;
        readonly myAccountOrigin?: string;
        readonly githubOrigin?: string;
      };
      /** Optional factory override for Squirewright sessions in tests. */
      squirewrightDriverFactory?: (ctx: {
        principal: BrokerPrincipal;
        sessionId: string;
        serviceUrl: string;
        profileDir?: string;
        proxy?: string;
        background?: boolean;
        ephemeral?: boolean;
        cdpEndpoint?: string;
      }) => Promise<SquirewrightDriver>;
      replVaultProviderFactory?: (ctx: {
        principal: BrokerPrincipal;
        sessionId: string;
        api: ApiClient | null;
      }) => ReplVaultProvider;
      /** Optional default trusted caller capture sink when sessions bind `captureDestination: { kind: "caller_sink" }`. */
      callerCaptureSink?: CallerCaptureSink;
      /** Optional named trusted caller capture sinks keyed by `sinkId`. */
      callerCaptureSinks?: Record<string, CallerCaptureSink>;
      /** Optional bound (ms) for remote takeover revoke requests during teardown. */
      takeoverRevokeTimeoutMs?: number;
    },
  ) {
    this.enableThirdPartyVaults = config.enableThirdPartyVaults ?? thirdPartyVaultsEnabled();
    this.assertVaultEnabled(config.defaultVaultProvider ?? "squire");
    this.takeoverCoordinator = new BrokerTakeoverCoordinator({
      ...(config.takeoverRevokeTimeoutMs !== undefined
        ? { revokeTimeoutMs: config.takeoverRevokeTimeoutMs }
        : {}),
    });
    this.shareGateway = new ShareGateway({
      ...(config.shareTunnelFactory !== undefined
        ? { tunnelFactory: config.shareTunnelFactory }
        : {}),
    });
    this.cookieFlushHold = new CookieFlushHoldTracker({
      ...(config.cookieFlushHoldMs !== undefined ? { holdMs: config.cookieFlushHoldMs } : {}),
    });
    let journal = config.ceremonyJournal;
    if (journal === undefined && config.ceremonyJournalPath !== undefined) {
      journal = new CeremonyJournal(config.ceremonyJournalPath);
      this.ownedJournal = journal;
    }
    this.authority = new BrokerAuthority({
      ...(config.ceremonyGate !== undefined ? { ceremonyGate: config.ceremonyGate } : {}),
      ...(journal !== undefined ? { ceremonyJournal: journal } : {}),
    });
    this.ownsUnlockCoordinator = config.vaultUnlockCoordinator === undefined;
    this.vaultUnlockCoordinator = config.vaultUnlockCoordinator ?? new UnlockCoordinator();
    let loadedPolicies: ReturnType<typeof loadBrokerVaultFetchPolicyConfig> = {};
    try {
      loadedPolicies = loadBrokerVaultFetchPolicyConfig({
        ...(config.vaultFetchPolicyPath !== undefined
          ? { policyPath: config.vaultFetchPolicyPath }
          : {}),
      });
    } catch (err) {
      this.vaultFetchPolicyLoadError =
        err instanceof BrokerRefusal
          ? err
          : new BrokerRefusal(
              "invalid_vault_fetch_policy",
              err instanceof Error ? err.message : String(err),
            );
    }
    const mergedDefaultPolicy: VaultFetchPolicyConfig | undefined =
      loadedPolicies.defaultPolicy !== undefined || config.vaultFetchPolicyConfig !== undefined
        ? {
            ...(loadedPolicies.defaultPolicy ?? {}),
            ...(config.vaultFetchPolicyConfig ?? {}),
          }
        : undefined;
    const rawProviderPolicies: Partial<Record<VaultProviderId, VaultFetchPolicyConfig>> = {
      ...(loadedPolicies.providerPolicies ?? {}),
      ...(config.vaultProviderFetchPolicies ?? {}),
    };
    const sharedTransportDefaults: VaultFetchPolicyConfig | undefined =
      mergedDefaultPolicy !== undefined
        ? {
            ...(mergedDefaultPolicy.allowedMethods !== undefined
              ? { allowedMethods: mergedDefaultPolicy.allowedMethods }
              : {}),
            ...(mergedDefaultPolicy.maxRedirects !== undefined
              ? { maxRedirects: mergedDefaultPolicy.maxRedirects }
              : {}),
            ...(mergedDefaultPolicy.maxResponseBytes !== undefined
              ? { maxResponseBytes: mergedDefaultPolicy.maxResponseBytes }
              : {}),
            ...(mergedDefaultPolicy.timeoutMs !== undefined
              ? { timeoutMs: mergedDefaultPolicy.timeoutMs }
              : {}),
            ...(mergedDefaultPolicy.crossOriginRedirectPolicy !== undefined
              ? { crossOriginRedirectPolicy: mergedDefaultPolicy.crossOriginRedirectPolicy }
              : {}),
          }
        : undefined;
    const hasSharedTransportDefaults =
      sharedTransportDefaults !== undefined && Object.keys(sharedTransportDefaults).length > 0;
    const resolvedProviderPolicies: Partial<Record<VaultProviderId, VaultFetchPolicyConfig>> = {};
    for (const id of ["squire", "1password", "bitwarden"] as const) {
      const specific = rawProviderPolicies[id];
      const fallbackRoutes =
        specific?.routes === undefined && mergedDefaultPolicy?.routes !== undefined
          ? mergedDefaultPolicy.routes
          : undefined;
      const fallbackHosts =
        specific?.allowedHosts === undefined && mergedDefaultPolicy?.allowedHosts !== undefined
          ? mergedDefaultPolicy.allowedHosts
          : undefined;
      if (specific !== undefined || fallbackRoutes !== undefined || fallbackHosts !== undefined) {
        resolvedProviderPolicies[id] = {
          ...(fallbackHosts !== undefined ? { allowedHosts: fallbackHosts } : {}),
          ...(fallbackRoutes !== undefined ? { routes: fallbackRoutes } : {}),
          ...(specific ?? {}),
        };
      }
    }
    this.vaultProviderFetchPolicies = resolvedProviderPolicies;
    this.vaultFetchPolicy =
      config.vaultFetchPolicy ??
      new LocalVaultFetchPolicy({
        ceremonyGate: this.authority.ceremonyGate,
        ...(hasSharedTransportDefaults ? { defaultPolicy: sharedTransportDefaults } : {}),
        ...(this.vaultFetchPolicyLoadError !== undefined
          ? { configError: this.vaultFetchPolicyLoadError }
          : {}),
      });
  }

  private createDefaultVaultRouter(
    getApi: () => ApiClient | null,
    getAccountId: () => string | null,
    getCurrentUrl?: () => string,
  ): VaultProviderRouter {
    const squirePolicyConfig = this.vaultProviderFetchPolicies.squire;
    const squireProvider =
      this.config.vaultProviders?.squire ??
      createSquireVaultProvider(getApi, {
        getAccountId,
        ...(getCurrentUrl !== undefined ? { getCurrentUrl } : {}),
        ...(this.config.cardReleaseOverrides !== undefined
          ? { cardReleaseOverrides: this.config.cardReleaseOverrides }
          : {}),
        fetchPolicy: this.vaultFetchPolicy,
        ...(squirePolicyConfig !== undefined ? { fetchPolicyConfig: squirePolicyConfig } : {}),
        ceremonyGate: this.authority.ceremonyGate,
      });
    const providers: Partial<Record<VaultProviderId, VaultProvider>> = { squire: squireProvider };
    if (this.enableThirdPartyVaults) {
      const onUnlockPrompt: VaultUnlockPromptHook = async (event) => {
        const notifyUser = brokerNotifier();
        await notifyUser?.(
          `Action required: unlock ${event.provider}${event.account ? ` (${event.account})` : ""} to continue.`,
          { status: "needs_owner_action", provider: event.provider, reason: event.reason },
        );
        await this.config.onVaultUnlockPrompt?.(event);
      };
      const revealApprover = this.config.vaultRevealApprover ?? createApiVaultRevealApprover(getApi);

      const opPolicyConfig = this.vaultProviderFetchPolicies["1password"];
      const bwPolicyConfig = this.vaultProviderFetchPolicies.bitwarden;

      providers["1password"] =
        this.config.vaultProviders?.["1password"] ??
        createOnePasswordVaultProvider({
          unlockCoordinator: this.vaultUnlockCoordinator,
          fetchPolicy: this.vaultFetchPolicy,
          ...(opPolicyConfig !== undefined ? { fetchPolicyConfig: opPolicyConfig } : {}),
          ceremonyGate: this.authority.ceremonyGate,
          onUnlockPrompt,
          revealApprover,
        });
      providers.bitwarden =
        this.config.vaultProviders?.bitwarden ??
        createBitwardenVaultProvider({
          unlockCoordinator: this.vaultUnlockCoordinator,
          fetchPolicy: this.vaultFetchPolicy,
          ...(bwPolicyConfig !== undefined ? { fetchPolicyConfig: bwPolicyConfig } : {}),
          ceremonyGate: this.authority.ceremonyGate,
          onUnlockPrompt,
          revealApprover,
        });
    }

    return new VaultProviderRouter({
      providers,
      defaultProvider: this.config.defaultVaultProvider ?? "squire",
      unlockCoordinator: this.vaultUnlockCoordinator,
      ceremonyGate: this.authority.ceremonyGate,
      ...(this.authority.ceremonyJournal !== undefined
        ? { journal: this.authority.ceremonyJournal }
        : {}),
      ownUnlockCoordinator: false,
      ...(this.vaultFetchPolicyLoadError !== undefined
        ? { fetchPolicyError: this.vaultFetchPolicyLoadError }
        : {}),
    });
  }

  /** Active driver backend selection (always `"squirewright"`). */
  get driverBackend(): DriverBackendKind {
    return resolveDriverBackendKind(this.config.driverBackend);
  }

  /** Advertise additive broker capability flags in `ConnectResult`. */
  connected(): Record<string, unknown> {
    return { capabilities: BROKER_CAPABILITIES };
  }

  private assertVaultEnabled(provider: VaultProviderId): void {
    if (!this.enableThirdPartyVaults && provider !== "squire") {
      throw new BrokerRefusal("provider_unavailable", `Vault provider "${provider}" is disabled on this broker`);
    }
  }

  private resolveBoundCaptureDestination(
    requested?:
      | {
          readonly kind: "vault";
          readonly provider: "squire" | "1password" | "bitwarden";
          readonly account?: string | undefined;
        }
      | { readonly kind: "caller_sink"; readonly sinkId?: string | undefined }
      | undefined,
  ): { destination: SessionCaptureDestination; explicit: boolean; sink?: CallerCaptureSink } {
    const normalizedSinkId =
      requested?.kind === "caller_sink"
        ? typeof requested.sinkId === "string" && requested.sinkId.trim().length > 0
          ? requested.sinkId.trim()
          : "default"
        : undefined;
    const destination: SessionCaptureDestination = requested
      ? requested.kind === "vault"
        ? {
            kind: "vault",
            provider: requested.provider,
            ...(requested.account !== undefined ? { account: requested.account } : {}),
          }
        : {
            kind: "caller_sink",
            sinkId: normalizedSinkId!,
          }
      : { kind: "vault", provider: this.config.defaultVaultProvider ?? "squire" };
    if (destination.kind === "vault") this.assertVaultEnabled(destination.provider);
    const sink =
      destination.kind === "caller_sink"
        ? (this.config.callerCaptureSinks?.[destination.sinkId ?? "default"] ??
          this.config.callerCaptureSink)
        : undefined;
    return {
      destination,
      explicit: requested !== undefined,
      ...(sink !== undefined ? { sink } : {}),
    };
  }

  /**
   * Register an opaque REPL session directly on this broker (e.g. for
   * headless/adapter-backed REPL sessions routed over the `rpc` wire method).
   */
  async openReplSession(
    principal: BrokerPrincipal,
    options: {
      driver: ReplDriverBackend;
      vault?: ReplVaultProvider;
      gmail?: { contextId: OpaqueContextId; read: GmailVerificationReader };
      liveShare?: ReplLiveShareProvider;
      onPinSession?: (kind: "ceremony" | "share", pinId?: string) => () => void;
      onTouchSession?: () => void;
      defaultEphemeralIdleTtlMs?: number;
      accountId?: string | null;
      targetId?: string;
      captureDestination?: SessionCaptureDestination;
      callerCaptureSink?: CallerCaptureSink;
      restrictedObserve?: boolean;
      cleanup?: () => void;
    },
  ): Promise<string> {
    const resolvedDest = this.resolveBoundCaptureDestination(options.captureDestination);
    let sessionAccountId: string | null = options.accountId ?? null;
    let sessionApi: ApiClient | null = null;
    const defaultVault =
      options.vault === undefined
        ? this.createDefaultVaultRouter(
            () => sessionApi,
            () => sessionAccountId,
          )
        : null;
    const effectiveSink = options.callerCaptureSink ?? resolvedDest.sink;
    const sessionId = await this.authority.open(principal, async () => ({
      targetId: options.targetId ?? "repl-opaque-target",
      invoke: async () => ({ ok: true }),
      close: async () => {
        const entry = this.replBridges.get(sessionId);
        if (entry !== undefined) {
          entry.bridge.close("session_closed");
          entry.cleanup?.();
          this.replBridges.delete(sessionId);
        }
        return true;
      },
      orphan: async () => undefined,
    }));
    const bridge = new ReplBrokerBridge({
      authority: this.authority,
      sessionId,
      principal,
      driver: options.driver,
      vault: options.vault ?? defaultVault!,
      ...(options.gmail !== undefined ? { gmail: options.gmail } : {}),
      captureDestination: resolvedDest.destination,
      captureDestinationExplicit: resolvedDest.explicit,
      ...(effectiveSink !== undefined ? { callerCaptureSink: effectiveSink } : {}),
      ...(options.restrictedObserve === true ? { restrictedObserve: true } : {}),
      ...(options.liveShare !== undefined ? { liveShare: options.liveShare } : {}),
      ...(options.onPinSession !== undefined ? { onPinSession: options.onPinSession } : {}),
      ...(options.onTouchSession !== undefined ? { onTouchSession: options.onTouchSession } : {}),
      ...(options.defaultEphemeralIdleTtlMs !== undefined
        ? { defaultEphemeralIdleTtlMs: options.defaultEphemeralIdleTtlMs }
        : {}),
      getAccountId: () => sessionAccountId,
      notifyHeightenedAuth: async (payload, signal) => {
        if (sessionApi === null) return undefined;
        return await sessionApi.notifyHeightenedAuth(payload, signal);
      },
      ...(this.authority.ceremonyJournal !== undefined
        ? { journal: this.authority.ceremonyJournal }
        : {}),
    });
    this.replBridges.set(sessionId, {
      principal: { ...principal },
      bridge,
      captureDestination: resolvedDest.destination,
      getAccountId: () => sessionAccountId,
      setAccountId: (next) => {
        sessionAccountId = next;
      },
      setApi: (nextApi) => {
        sessionApi = nextApi;
      },
      getTopOrigin: async () => {
        try {
          const current = await options.driver.currentPage();
          return current.origin;
        } catch {
          return null;
        }
      },
      cleanup: () => {
        defaultVault?.cleanup();
        options.cleanup?.();
      },
    });
    return sessionId;
  }

  private apiFor(principal: BrokerPrincipal, account: BrokerAccount | undefined): ApiClient | null {
    if (account === undefined) return null;
    const key = JSON.stringify([
      account.accountId,
      account.agentSessionToken,
      account.apiBaseUrl,
      account.machineToken ?? "",
    ]);
    let owned = this.apis.get(principal.clientId);
    if (owned === undefined) {
      owned = new Map<string, ApiClient>();
      this.apis.set(principal.clientId, owned);
    }
    let api = owned.get(key);
    if (api === undefined) {
      const build = this.config.apiFactory ?? ((config: ApiClientConfig) => new ApiClient(config));
      api = build({
        apiBaseUrl: account.apiBaseUrl,
        registryBaseUrl: this.config.registryBaseUrl,
        agentSessionToken: account.agentSessionToken,
        accountId: account.accountId,
        agentIdentity: principal.agentId,
        ...(account.machineToken !== undefined ? { machineToken: account.machineToken } : {}),
      });
      owned.set(key, api);
    }
    return api;
  }

  /** Transport dispatch for broker wire operations. */
  async call(
    principal: BrokerPrincipal,
    method: string,
    params: Record<string, unknown>,
    requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    const dispatch = async (signal?: AbortSignal): Promise<unknown> => {
      if (method === "open") return await this.open(principal, params, requestId, signal);
      if (method === "close") return await this.closeSession(principal, params, requestId);
      if (method === "rpc") return await this.rpc(principal, params, requestId, signal);
      if (method === "handoff") return await this.handoffSession(principal, params);
      if (method === "resume") return await this.resumeSession(principal, params);
      throw new BrokerRefusal("unknown_method", "Unknown broker method");
    };
    if (requestSignal === undefined && (method === "open" || method === "rpc")) {
      return await this.withRegisteredRequest(principal, requestId, (signal) => dispatch(signal));
    }
    return await dispatch(requestSignal);
  }

  /** Internal daemon-only helper: fetch a URL through an owned ceremony session's cookie jar. */
  async ceremonyFetchText(
    principal: BrokerPrincipal,
    sessionId: string,
    url: string,
  ): Promise<{ status: number; finalUrl: string; bodyText: string } | null> {
    this.authority.assertOwnedSession(principal, sessionId);
    const entry = this.replBridges.get(sessionId);
    if (entry?.ceremonyDriver === undefined || entry.ceremonySessionView === undefined) {
      return null;
    }
    const page = await entry.ceremonySessionView.currentPage();
    return await entry.ceremonyDriver.fetchText(page.handle, url);
  }

  /** Internal daemon-only helper: execute a bounded credentialed POST inside an owned ceremony tab. */
  async ceremonyPostJson(
    principal: BrokerPrincipal,
    sessionId: string,
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ status: number; bodyText: string } | null> {
    this.authority.assertOwnedSession(principal, sessionId);
    const entry = this.replBridges.get(sessionId);
    if (
      entry?.ceremonyDriver === undefined ||
      entry.ceremonySessionView === undefined ||
      typeof entry.ceremonyDriver.ceremonyPostJson !== "function"
    ) {
      return null;
    }
    const page = await entry.ceremonySessionView.currentPage();
    return await entry.ceremonyDriver.ceremonyPostJson(page.handle, url, headers, timeoutMs);
  }

  /** Internal daemon-only helper: probe signed-in provider identities through an owned ceremony session. */
  async ceremonyReadProviderIdentities(
    principal: BrokerPrincipal,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly google: readonly { readonly email: string; readonly authUserIndex: number }[];
    readonly github: readonly string[];
    readonly activeGitHubUsername: string | null;
  } | null> {
    this.authority.assertOwnedSession(principal, sessionId);
    const entry = this.replBridges.get(sessionId);
    if (
      entry?.ceremonyDriver === undefined ||
      typeof entry.ceremonyDriver.readProviderIdentities !== "function"
    ) {
      return null;
    }
    return await entry.ceremonyDriver.readProviderIdentities(
      signal,
      this.config.providerIdentityOrigins,
    );
  }

  /**
   * Internal daemon-only helper: expose an owned ceremony tab through
   * `ShareGateway` (`live-share.ts`) with zero-URL `{ type: "handoff" }` support.
   */
  async ceremonyStartShare(
    principal: BrokerPrincipal,
    sessionId: string,
    options: {
      handoffBaseUrl?: string;
      relayAuth?: ShareRelayAuth;
      onHandoffPageReached?: () => void;
      namedTunnel?: { hostname: string; port: number };
      ttlMs?: number;
      onExpired?: () => void;
      onTunnelRecovered?: (newUrl: string) => void;
    } = {},
  ): Promise<{
    url: string;
    stop: () => Promise<void>;
    sendHandoff: (handoffUrl?: string) => boolean;
  }> {
    this.authority.assertOwnedSession(principal, sessionId);
    const entry = this.replBridges.get(sessionId);
    if (entry?.ceremonyDriver === undefined || entry.ceremonySessionView === undefined) {
      throw new BrokerRefusal("stale_lease", "Ceremony session has no live driver");
    }
    const driver = entry.ceremonyDriver;
    const page = await entry.ceremonySessionView.currentPage();
    const resolvedProfileDir = entry.ceremonyProfileDir;
    const resolvedHandoffBaseUrl =
      options.handoffBaseUrl ??
      this.config.handoffBaseUrl ??
      process.env.TRUSTY_SQUIRE_WEB_URL ??
      process.env.TRUSTY_SQUIRE_INSTALL_BASE_URL ??
      "https://trustysquire.ai";

    const daemonNamed = namedTunnelConfig();
    const needsDedicatedGateway =
      options.namedTunnel !== undefined &&
      this.config.shareTunnelFactory === undefined &&
      (daemonNamed === null ||
        daemonNamed.hostname !== options.namedTunnel.hostname ||
        daemonNamed.port !== options.namedTunnel.port);

    const dedicatedGateway = needsDedicatedGateway
      ? new ShareGateway({
          env: {
            ...process.env,
            TS_LOGIN_PUBLIC_HOSTNAME: options.namedTunnel!.hostname,
            TS_LOGIN_LOCAL_PORT: String(options.namedTunnel!.port),
          },
        })
      : null;
    const gateway = dedicatedGateway ?? this.shareGateway;

    const persistCookies = async (): Promise<void> => {
      if (resolvedProfileDir === undefined) return;
      this.cookieFlushHold.markHandback(resolvedProfileDir);
      const cookies = await driver.exportCookies().catch(() => null);
      if (cookies !== null) {
        try {
          saveCookieJournal(resolvedProfileDir, cookies);
        } catch {
          // Best-effort local cookie journal persistence.
        }
      }
    };

    const provider = createSquirewrightLiveShareProvider(driver, {
      gateway,
      handoffBaseUrl: resolvedHandoffBaseUrl,
      ...(options.relayAuth !== undefined ? { relayAuth: options.relayAuth } : {}),
      ...(options.onHandoffPageReached !== undefined
        ? { onHandoffPageReached: options.onHandoffPageReached }
        : {}),
      ...(options.ttlMs !== undefined ? { lifetimeMs: options.ttlMs } : {}),
      ...(options.onTunnelRecovered !== undefined
        ? {
            onTunnelRecovered: (newUrl) => {
              options.onTunnelRecovered?.(newUrl);
            },
          }
        : {}),
      onHandback: persistCookies,
    });

    let stoppingExplicitly = false;
    let started: { url: string; expiresAt: string };
    try {
      started = await provider.startShare({
        handle: page.handle,
        mode: "takeover",
        onEnded: () => {
          if (!stoppingExplicitly) {
            options.onExpired?.();
          }
        },
      });
    } catch (err) {
      stoppingExplicitly = true;
      await provider.stopShare().catch(() => undefined);
      await dedicatedGateway?.close().catch(() => undefined);
      throw err;
    }

    let stopped = false;
    return {
      url: started.url,
      sendHandoff: (handoffUrl?: string) => provider.sendHandoff(handoffUrl),
      stop: async () => {
        if (stopped) return;
        stopped = true;
        stoppingExplicitly = true;
        await persistCookies().catch(() => undefined);
        await provider.stopShare().catch(() => undefined);
        await dedicatedGateway?.close().catch(() => undefined);
      },
    };
  }

  /** handoff: detach an owned session so an authorized CLI invocation can resume it. */
  async handoffSession(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
  ): Promise<HandoffResult> {
    const parsed = handoffWireSchema.safeParse(params);
    if (!parsed.success) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid handoff payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsed.data;
    const entry = this.replBridges.get(input.sessionId);
    const accountId = input.account?.accountId ?? entry?.getAccountId() ?? null;
    const resumeToken = this.authority.handoff(principal, input.sessionId, accountId);
    return {
      sessionId: input.sessionId,
      resumeToken,
      handedOff: true,
    };
  }

  /** resume: claim a previously handed-off session on a new broker wire connection. */
  async resumeSession(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
  ): Promise<ResumeResult> {
    const parsed = resumeWireSchema.safeParse(params);
    if (!parsed.success) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid resume payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsed.data;
    const accountId = input.account?.accountId ?? null;
    this.authority.resume(principal, input.sessionId, {
      accountId,
      ...(input.resumeToken !== undefined ? { resumeToken: input.resumeToken } : {}),
    });
    const entry = this.replBridges.get(input.sessionId);
    if (entry !== undefined) {
      entry.principal = { ...principal };
      entry.bridge.transferPrincipal(principal);
      if (input.account !== undefined) {
        setServingAccountId(input.account.accountId);
        entry.setAccountId(input.account.accountId);
        entry.setApi?.(this.apiFor(principal, input.account));
        entry.setRelayAuth?.(relayAuthFromAccount(input.account));
      }
    }
    return {
      sessionId: input.sessionId,
      resumed: true,
    };
  }

  /** rpc: versioned broker RPC routed to a session's `ReplBrokerBridge` (or sessionless vault RPC). */
  async rpc(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
    requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<BrokerRpcResponse> {
    const parsed = rpcWireSchema.safeParse(params);
    if (!parsed.success) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid broker rpc payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsed.data;
    if (input.sessionId === undefined) {
      const api = this.apiFor(principal, input.account);
      if (input.account !== undefined) {
        setServingAccountId(input.account.accountId);
      }
      const defaultVault = this.createDefaultVaultRouter(
        () => api,
        () => input.account?.accountId ?? null,
      );
      const vaultProvider =
        this.config.replVaultProviderFactory?.({
          principal,
          sessionId: "",
          api,
        }) ?? defaultVault;
      const bridge = new ReplBrokerBridge({
        authority: this.authority,
        sessionId: "",
        principal,
        driver: SESSIONLESS_STUB_DRIVER,
        vault: vaultProvider,
        getAccountId: () => input.account?.accountId ?? null,
        ...(this.authority.ceremonyJournal !== undefined
          ? { journal: this.authority.ceremonyJournal }
          : {}),
      });
      try {
        const dispatched = await bridge.dispatch(
          requestId,
          input.method,
          input.params,
          requestSignal,
        );
        return {
          rpcVersion: 1,
          ok: dispatched.ok,
          ...(dispatched.ok ? { result: dispatched.result } : {}),
          ...(dispatched.error !== undefined ? { error: dispatched.error } : {}),
          receipt: dispatched.receipt,
        };
      } finally {
        bridge.close("sessionless_rpc_complete");
        defaultVault.cleanup();
      }
    }
    const entry = this.replBridges.get(input.sessionId);
    if (
      entry === undefined ||
      entry.principal.clientId !== principal.clientId ||
      entry.principal.agentId !== principal.agentId
    ) {
      throw new BrokerRefusal("stale_lease", "Session does not name an owned live REPL session");
    }
    if (input.account !== undefined) {
      setServingAccountId(input.account.accountId);
      entry.setAccountId(input.account.accountId);
      entry.setApi?.(this.apiFor(principal, input.account));
      entry.setRelayAuth?.(relayAuthFromAccount(input.account));
    }
    const dispatched = await entry.bridge.dispatch(
      requestId,
      input.method,
      input.params,
      requestSignal,
    );
    return {
      rpcVersion: 1,
      ok: dispatched.ok,
      ...(dispatched.ok ? { result: dispatched.result } : {}),
      ...(dispatched.error !== undefined ? { error: dispatched.error } : {}),
      receipt: dispatched.receipt,
      ...(dispatched.callerSinkDelivery !== undefined
        ? { callerSinkDelivery: dispatched.callerSinkDelivery }
        : {}),
      ...(dispatched.callerSinkReconcile !== undefined
        ? { callerSinkReconcile: dispatched.callerSinkReconcile }
        : {}),
    };
  }

  async withRegisteredRequest<T>(
    principal: BrokerPrincipal,
    requestId: string,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([principal.clientId, requestId]);
    if (this.requestControllers.has(key))
      throw new BrokerRefusal("duplicate_pending", "Request is already registered");
    const controller = new AbortController();
    this.requestControllers.set(key, { principalId: principal.clientId, controller });
    attachOperatorRequestAbort(controller.signal, (reason) => {
      if (!controller.signal.aborted) controller.abort(reason);
    });
    try {
      return await operation(controller.signal);
    } finally {
      this.requestControllers.delete(key);
    }
  }

  cancel(principal: BrokerPrincipal, requestId: string): boolean {
    const active = this.requestControllers.get(JSON.stringify([principal.clientId, requestId]));
    if (active === undefined) return false;
    active.controller.abort(new BrokerRefusal("cancelled", "Caller cancelled the request"));
    return true;
  }

  abort(principal: BrokerPrincipal, requestId: string): boolean {
    return this.cancel(principal, requestId);
  }

  profileDirectory(profile?: string): string {
    return profile !== undefined && profile !== "default"
      ? resolveNamedProfileDir(
          profile,
          this.config.profilesRootDir !== undefined
            ? { profilesRootDir: this.config.profilesRootDir }
            : undefined,
        )
      : resolveDefaultProfileDir(
          this.config.defaultProfileDir,
          currentProfileDir(),
          this.config.profilesRootDir,
        );
  }

  private async resolveDurableProfile(
    input: {
      profile?: string | undefined;
      ephemeral?: boolean | undefined;
    },
    accountId?: string | null,
  ): Promise<{
    readonly profileDir: string | undefined;
    readonly profile: string | null;
    readonly profiles: readonly ProfileSummary[];
  }> {
    if (input.ephemeral === true) {
      return {
        profileDir: undefined,
        profile: null,
        profiles: [],
      };
    }
    const defaultProfileDir = this.profileDirectory();
    const resolvedDefault = await resolveDefaultDurableProfile({
      defaultProfileDir,
      ...(this.config.profilesRootDir !== undefined
        ? { profilesRootDir: this.config.profilesRootDir }
        : {}),
      ...(accountId !== undefined ? { accountId } : {}),
    });
    if (input.profile !== undefined) {
      const profileDir = this.profileDirectory(input.profile);
      return {
        profileDir,
        profile: input.profile,
        profiles: resolvedDefault.profiles,
      };
    }
    return resolvedDefault;
  }

  /** Squirewright driver CAPTCHA options (tier config plus the optional vision solver). */
  private squirewrightCaptchaDriverOptions(): { captchaOptions?: Tier1CaptchaOptions } {
    const base = this.config.squirewrightCaptchaOptions;
    const solver = this.config.captchaVisionSolver;
    if (base === undefined && solver === undefined) return {};
    return {
      captchaOptions: {
        ...base,
        ...(solver !== undefined ? { captchaVisionSolver: solver } : {}),
      },
    };
  }

  private resolveExternalCustody(): BrokerBrowserCustody {
    const installed = brokerBrowserCustody();
    if (installed !== undefined) {
      return installed;
    }
    if (this.fallbackCustody === undefined) {
      this.fallbackCustody = new MultiProfileBrokerCustody({
        defaultProfileDir: this.profileDirectory(),
        ...(this.config.profilesRootDir !== undefined
          ? { profilesRootDir: this.config.profilesRootDir }
          : {}),
      });
    }
    return this.fallbackCustody;
  }

  /** open: start one Squirewright browser session on the shared broker. */
  async open(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
    _requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<OpenResult> {
    const parsed = openSchema.parse(params);
    const profile = normalizeProfileSelection(parsed.profile);
    const input = { ...parsed, profile: profile === "default" ? undefined : profile };
    if (input.profile !== undefined && input.ephemeral === true) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "Cannot combine named durable profile with ephemeral: true",
      );
    }
    if (input.profile !== undefined) this.profileDirectory(input.profile);
    return await this.openSquirewrightSession(principal, input, requestSignal);
  }

  private async resolveAccountDefaultProxy(
    api: ApiClient | null,
    accountId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProxySettings | null> {
    if (api === null || typeof api.getBrowserProxy !== "function") {
      return null;
    }
    const cacheKey = accountId ?? "__default__";
    try {
      const rawResponse: unknown = await api.getBrowserProxy({ signal, timeoutMs: 3_000 });
      if (
        rawResponse === null ||
        typeof rawResponse !== "object" ||
        Array.isArray(rawResponse) ||
        typeof (rawResponse as { configured?: unknown }).configured !== "boolean"
      ) {
        throw new BrokerRefusal(
          "invalid_proxy_config",
          "Account browser proxy response is malformed; refusing direct egress.",
        );
      }
      const response = rawResponse as {
        configured: boolean;
        proxy_url?: unknown;
      };
      if (response.configured === false) {
        if (response.proxy_url !== null) {
          throw new BrokerRefusal(
            "invalid_proxy_config",
            "Account browser proxy response is malformed; refusing direct egress.",
          );
        }
        this.observedAccountProxy.set(cacheKey, false);
        return null;
      }
      if (typeof response.proxy_url !== "string") {
        throw new BrokerRefusal(
          "invalid_proxy_config",
          "Account browser proxy response is missing proxy_url; refusing direct egress.",
        );
      }
      let parsed: ProxySettings;
      try {
        parsed = validateProxyUrl(response.proxy_url);
      } catch (err) {
        throw new BrokerRefusal(
          "invalid_proxy_config",
          `Account browser proxy URL is invalid (${
            err instanceof Error ? err.message : "malformed URL"
          }); refusing direct egress.`,
        );
      }
      this.observedAccountProxy.set(cacheKey, true);
      return parsed;
    } catch (err) {
      if (err instanceof BrokerRefusal) throw err;
      if (signal.aborted) {
        throw new BrokerRefusal("cancelled", "Start cancelled");
      }
      if (err instanceof ApiCallError && err.status === 404) {
        return null;
      }
      if (this.observedAccountProxy.get(cacheKey) === true) {
        throw new BrokerRefusal(
          "proxy_config_unavailable",
          "Unable to refresh account browser proxy configuration; refusing direct egress.",
        );
      }
      return null;
    }
  }

  private async isAccountInboxOtpAllowed(
    api: ApiClient | null,
    accountId: string | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    const cacheKey = accountId ?? "__default__";
    if (api === null || typeof api.getAccountPreferences !== "function") {
      return this.observedAccountInboxOtp.get(cacheKey)?.allowed !== false;
    }
    try {
      const rawResponse: unknown = await api.getAccountPreferences({ signal, timeoutMs: 3_000 });
      const parsed = parseAccountPreferencesResponse(rawResponse);
      const { consent_operator_inbox_otp: allowed, revision } = parsed.preferences;
      const latest = this.observedAccountInboxOtp.get(cacheKey);
      if (latest !== undefined && revision < latest.revision) {
        return latest.allowed;
      }
      if (latest !== undefined && revision === latest.revision && latest.allowed === false) {
        return false;
      }
      this.observedAccountInboxOtp.set(cacheKey, { allowed, revision });
      return allowed;
    } catch {
      if (signal.aborted) {
        throw signal.reason;
      }
      if (this.observedAccountInboxOtp.get(cacheKey)?.allowed === false) {
        return false;
      }
      return true;
    }
  }

  private async openSquirewrightSession(
    principal: BrokerPrincipal,
    input: z.infer<typeof openSchema>,
    requestSignal?: AbortSignal,
  ): Promise<OpenResult> {
    if (requestSignal?.aborted) throw requestSignal.reason;
    const resolvedDest = this.resolveBoundCaptureDestination(input.captureDestination);
    const account = input.account;
    const pinnedApi = this.apiFor(principal, account);
    setServingAccountId(account?.accountId ?? null);

    const isEphemeral = input.ephemeral === true;
    let allowedCookieOriginsSet: ReadonlySet<string> | null = null;
    if (input.allowedCookieOrigins !== undefined) {
      try {
        allowedCookieOriginsSet = new Set(
          normalizeAllowedCookieOrigins(input.allowedCookieOrigins),
        );
      } catch (err) {
        throw new BrokerRefusal(
          "invalid_arguments",
          err instanceof Error ? err.message : "Invalid allowedCookieOrigins",
        );
      }
    }
    const resolvedProfile = await this.resolveDurableProfile(input, account?.accountId);
    const profileDir = resolvedProfile.profileDir;
    const activeProfileName = resolvedProfile.profile;

    if (!isEphemeral && profileDir !== undefined && account?.accountId !== undefined) {
      await assertProfileAccountBinding(profileDir, account.accountId);
    }

    const effectiveCdpEndpoint =
      this.config.cdpEndpoint ??
      (process.env.BOT_CDP_ENDPOINT !== undefined && process.env.BOT_CDP_ENDPOINT.trim().length > 0
        ? process.env.BOT_CDP_ENDPOINT.trim()
        : undefined);

    let currentUrl = input.serviceUrl;
    let targetId =
      effectiveCdpEndpoint !== undefined ? "squirewright-remote-cdp" : "squirewright-cdp";
    let captchaOwnerAction:
      | {
          status: "needs_owner_action";
          reason: "captcha_challenge_wall" | "captcha_unsolved";
          kind: string;
          attempts: number;
          frameUrl: string;
          detail?: string;
        }
      | undefined;
    let captchaEscalation: { shareUrl?: string; expiresAt?: string } = {};

    let captchaVisionChallenge: LocalCaptchaVisionChallenge | undefined;

    const sessionId = await this.authority.open(
      principal,
      async (id, signal) => {
        if (signal.aborted) throw new BrokerRefusal("cancelled", "Start cancelled");
        const requestedBackground = input.background;
        const requestedProxyKey = input.proxy !== undefined ? canonicalProxyKey(input.proxy) : null;
        const envProxyOverride =
          effectiveCdpEndpoint === undefined && input.proxy === undefined
            ? parseEnvProxyOverride()
            : { kind: "unset" as const };
        const overrideProxy: ProxySettings | "direct" | null =
          envProxyOverride.kind === "direct"
            ? "direct"
            : envProxyOverride.kind === "proxy"
              ? envProxyOverride.proxy
              : null;
        const requireDirectProxy = input.proxy === undefined && overrideProxy === "direct";
        const stickyProxy =
          !isEphemeral && profileDir !== undefined && overrideProxy === null
            ? peekStickyProxyForProfile(profileDir)
            : null;
        const accountDefaultProxy =
          effectiveCdpEndpoint === undefined &&
          input.proxy === undefined &&
          envProxyOverride.kind === "unset" &&
          stickyProxy === null
            ? await this.resolveAccountDefaultProxy(pinnedApi, account?.accountId, signal)
            : null;
        const useSharedCell =
          !isEphemeral &&
          profileDir !== undefined &&
          this.config.squirewrightDriverFactory === undefined &&
          effectiveCdpEndpoint === undefined;

        let driver: SquirewrightDriver;
        let externalCellHandle: ExternalBrowserCellHandle<SquirewrightDriver> | null = null;
        let sessionView: SquirewrightSessionView | null = null;
        let releaseDriverPromise: Promise<void> | null = null;

        if (useSharedCell) {
          const overrideProxyKey =
            overrideProxy !== null && overrideProxy !== "direct"
              ? canonicalProxyKey(overrideProxy)
              : null;
          const requestedOrOverrideProxyKey = requestedProxyKey ?? overrideProxyKey;
          const effectiveProxyKey = requireDirectProxy
            ? null
            : (requestedOrOverrideProxyKey ??
              canonicalProxyKey(stickyProxy) ??
              canonicalProxyKey(accountDefaultProxy));
          const externalCustody = this.resolveExternalCustody();
          // An SSH/remote ceremony caller must be able to join an already-running
          // headed desktop cell in a background tab (without popping a window) OR
          // launch a fresh background/headless cell when none is running yet.
          const cellBackground =
            input.ceremony === true &&
            (requestedBackground === true || input.callerHasDisplay === false)
              ? undefined
              : requestedBackground;
          externalCellHandle = await externalCustody.acquireExternalCell<SquirewrightDriver>({
            profileDir,
            ...(activeProfileName !== null ? { profile: activeProfileName } : {}),
            ...(cellBackground !== undefined ? { background: cellBackground } : {}),
            proxyKey: requestedOrOverrideProxyKey,
            ...(requireDirectProxy ? { requireDirectProxy: true } : {}),
            initialProxyKey: effectiveProxyKey,
            signal,
            deferIdleTeardownMs: (cellDir) => this.cookieFlushHold.remainingHoldMs(cellDir),
            launch: async ({
              profileDir: cellProfileDir,
              background: launchBackground,
              launchMarker,
              signal: launchSignal,
              withProfileLease,
              onProcessSpawned,
              onSpawned,
            }) => {
              const launched = await SquirewrightDriver.launch({
                background: launchBackground,
                ...(input.callerHasDisplay !== undefined
                  ? { callerHasDisplay: input.callerHasDisplay }
                  : {}),
                ...(this.config.squirewrightHeadless !== undefined
                  ? { headless: this.config.squirewrightHeadless }
                  : {}),
                profileDir: cellProfileDir,
                launchMarker,
                gracefulQuitTimeoutMs: () =>
                  this.cookieFlushHold.effectiveGracefulQuitTimeoutMs(3_000, cellProfileDir),
                onProcessSpawned,
                onChromeSpawned: onSpawned,
                ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
                ...(overrideProxy !== null ? { overrideProxy } : {}),
                ...(accountDefaultProxy !== null ? { defaultProxy: accountDefaultProxy } : {}),
                ...(this.config.squirewrightProbeEgressGeo !== undefined
                  ? { probeEgressGeo: this.config.squirewrightProbeEgressGeo }
                  : {}),
                withProfileLease,
                ...this.squirewrightCaptchaDriverOptions(),
                signal: launchSignal,
              });
              // Restore persisted session-only cookies from the encrypted local
              // journal before admitting agent sessions (persistent cookies stay
              // owned by Chrome's own SQLite Cookies DB).
              const savedJournal = loadCookieJournal(cellProfileDir);
              if (savedJournal !== null && savedJournal.cookies.length > 0) {
                await launched.restoreCookies(savedJournal.cookies).catch(() => undefined);
              }
              return {
                driver: launched,
                proxyKey: launched.effectiveProxyUrl,
                isClosed: () => launched.client.isClosed,
                isProcessExited: () => launched.isProcessExited,
                chromeIdentity: () => launched.chromeIdentity,
                close: async () => {
                  // Snapshot session cookies into encrypted journal before graceful quit;
                  // always replace the journal on a successful read (even when empty) so
                  // cleared/logged-out cookies are never resurrected on next launch.
                  const cookies = await launched.exportCookies().catch(() => null);
                  if (cookies !== null) {
                    try {
                      saveCookieJournal(cellProfileDir, cookies);
                    } catch {
                      // Best-effort local cookie journal persistence.
                    }
                  }
                  await launched.close();
                },
              };
            },
          });
          driver = externalCellHandle.driver;
        } else {
          const resolvedFactoryProxy =
            input.proxy ??
            (overrideProxy === "direct"
              ? undefined
              : overrideProxy !== null
                ? proxySettingsToUrl(overrideProxy)
                : stickyProxy !== null
                  ? proxySettingsToUrl(stickyProxy)
                  : accountDefaultProxy !== null
                    ? proxySettingsToUrl(accountDefaultProxy)
                    : undefined);
          driver =
            this.config.squirewrightDriverFactory !== undefined
              ? await this.config.squirewrightDriverFactory({
                  principal,
                  sessionId: id,
                  serviceUrl: input.serviceUrl,
                  ...(profileDir !== undefined ? { profileDir } : {}),
                  ...(resolvedFactoryProxy !== undefined ? { proxy: resolvedFactoryProxy } : {}),
                  ...(input.background !== undefined ? { background: input.background } : {}),
                  ...(isEphemeral ? { ephemeral: true } : {}),
                  ...(effectiveCdpEndpoint !== undefined
                    ? { cdpEndpoint: effectiveCdpEndpoint }
                    : {}),
                })
              : effectiveCdpEndpoint !== undefined
                ? await SquirewrightDriver.connect({
                    cdpEndpoint: effectiveCdpEndpoint,
                    ...this.squirewrightCaptchaDriverOptions(),
                    signal,
                  })
                : await SquirewrightDriver.launch({
                    background: requestedBackground ?? true,
                    ...(input.callerHasDisplay !== undefined
                      ? { callerHasDisplay: input.callerHasDisplay }
                      : {}),
                    ...(this.config.squirewrightHeadless !== undefined
                      ? { headless: this.config.squirewrightHeadless }
                      : {}),
                    ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
                    ...(overrideProxy !== null ? { overrideProxy } : {}),
                    ...(accountDefaultProxy !== null ? { defaultProxy: accountDefaultProxy } : {}),
                    ...(this.config.squirewrightProbeEgressGeo !== undefined
                      ? { probeEgressGeo: this.config.squirewrightProbeEgressGeo }
                      : {}),
                    ...this.squirewrightCaptchaDriverOptions(),
                    signal,
                  });
        }

        const releaseDriver = (): Promise<void> => {
          if (releaseDriverPromise !== null) return releaseDriverPromise;
          releaseDriverPromise = (async () => {
            if (externalCellHandle !== null) {
              await externalCellHandle.release(async () => {
                if (sessionView !== null) {
                  await sessionView.closeOwnedPages().catch(() => undefined);
                }
              });
              return;
            }
            await driver.close().catch(() => undefined);
          })();
          return releaseDriverPromise;
        };

        targetId =
          driver.transportKind === "websocket" ? "squirewright-remote-cdp" : "squirewright-cdp";

        let landed: OpaquePageInfo;
        try {
          const claimInitialPage =
            externalCellHandle !== null ? externalCellHandle.claimedInitialPage : true;
          if (!claimInitialPage) {
            const openInBackground =
              input.ceremony === true &&
              (requestedBackground === true || input.callerHasDisplay === false);
            landed = await withOperatorRequestContext(signal, () =>
              driver.newPage({
                ...(input.serviceUrl.length > 0 ? { url: input.serviceUrl } : {}),
                // An SSH/remote ceremony caller talking to an already-running desktop
                // broker must never pop or raise a foreground window onto the desktop.
                ...(openInBackground ? { background: true } : { newWindow: true }),
                ...(allowedCookieOriginsSet !== null
                  ? { allowedCookieOrigins: allowedCookieOriginsSet }
                  : {}),
              }),
            );
          } else {
            const initialPage = (await driver.listPages())[0] ?? (await driver.currentPage());
            if (allowedCookieOriginsSet !== null) {
              await driver.setPageAllowedCookieOrigins(
                initialPage.handle.pageId,
                allowedCookieOriginsSet,
              );
            }
            if (input.serviceUrl.length > 0 && initialPage.url !== input.serviceUrl) {
              await withOperatorRequestContext(signal, () =>
                driver.navigate(input.serviceUrl, initialPage.handle),
              );
            }
            const refreshed = (await driver.listPages()).find(
              (p) => p.handle.pageId === initialPage.handle.pageId,
            );
            landed = refreshed ?? initialPage;
          }
          sessionView = new SquirewrightSessionView(
            driver,
            landed.handle.pageId,
            allowedCookieOriginsSet,
          );
          currentUrl = landed.url;
          if (input.ceremony !== true) {
            const captcha = await sessionView.attemptLocalCaptcha(landed.handle, {
              screenshotsBlocked: input.restrictedObserve === true,
            });
            if (captcha.status === "needs_owner_action") {
              captchaOwnerAction = captcha;
            } else if (captcha.status === "vision_challenge") {
              captchaVisionChallenge = scrubCaptchaVisionChallenge(captcha.challenge);
            }
          }
        } catch (err) {
          await releaseDriver();
          throw err;
        }

        const resolvedProfileDir = externalCellHandle?.profileDir ?? profileDir;
        // Only the broker-owned browser cell (`externalCellHandle`) owns a
        // persistent local profile directory. Externally attached CDP sessions
        // (`cdpEndpoint` / `BOT_CDP_ENDPOINT`) and ephemeral/factory
        // sessions must NEVER export their cookies into the local profile journal.
        const ownedJournalProfileDir =
          !isEphemeral && externalCellHandle !== null ? externalCellHandle.profileDir : undefined;
        const persistOwnedProfileCookies = async (): Promise<void> => {
          if (ownedJournalProfileDir === undefined) return;
          const cookies = await driver.exportCookies().catch(() => null);
          if (cookies !== null) {
            try {
              saveCookieJournal(ownedJournalProfileDir, cookies);
            } catch {
              // Best-effort local cookie journal persistence.
            }
          }
        };
        const resolvedHandoffBaseUrl =
          this.config.handoffBaseUrl ??
          process.env.TRUSTY_SQUIRE_WEB_URL ??
          process.env.TRUSTY_SQUIRE_INSTALL_BASE_URL ??
          "https://trustysquire.ai";
        const TAKEOVER_MAX_TTL_MS = 30 * 60 * 1000;
        const TAKEOVER_DEFAULT_TTL_MS = 10 * 60 * 1000;
        let replBridgeRef: ReplBrokerBridge | null = null;
        let deferredDisconnect = false;
        let deferredCleanupTimer: ReturnType<typeof setTimeout> | null = null;
        let finalizePromise: Promise<void> | null = null;
        const clearDeferredCleanupTimer = (): void => {
          if (deferredCleanupTimer !== null) {
            clearTimeout(deferredCleanupTimer);
            deferredCleanupTimer = null;
          }
        };
        let finalizeSessionRef:
          | ((reason: string, options?: { readonly revokeRemote?: boolean }) => Promise<void>)
          | null = null;
        let sessionRelayAuth: ShareRelayAuth | undefined = relayAuthFromAccount(account);
        const liveShareProvider = createSquirewrightLiveShareProvider(driver, {
          gateway: this.shareGateway,
          handoffBaseUrl: resolvedHandoffBaseUrl,
          getRelayAuth: () => sessionRelayAuth,
          waitForAtomicOperation: async () => {
            await replBridgeRef?.waitForAtomicVaultOperation();
          },
          onControlChanged: (state) => {
            replBridgeRef?.noteHumanControlChanged(state);
          },
          onTunnelRecovered: (newUrl, expiresAt) => {
            void this.takeoverCoordinator
              .updateUpstreamForSession(id, newUrl, expiresAt)
              .catch(() => undefined);
          },
          onHandback: async () => {
            if (ownedJournalProfileDir !== undefined) {
              this.cookieFlushHold.markHandback(ownedJournalProfileDir);
              await persistOwnedProfileCookies();
            }
            const revokeTask = this.takeoverCoordinator
              .completeForSession(id, { revoke: true, reason: "handback" })
              .catch(() => undefined);
            if (deferredDisconnect) {
              await Promise.allSettled([
                finalizeSessionRef?.("handback", { revokeRemote: false }) ?? Promise.resolve(),
                revokeTask,
              ]);
            } else {
              await revokeTask;
            }
          },
        });
        const unbindGate = driver.bindCeremonyGate(this.authority.ceremonyGate);
        let sessionApi: ApiClient | null = pinnedApi;
        let sessionAccountId: string | null = account?.accountId ?? null;
        const defaultVault = this.createDefaultVaultRouter(
          () => sessionApi,
          () => sessionAccountId,
          () => currentUrl,
        );
        const vaultProvider =
          this.config.replVaultProviderFactory?.({
            principal,
            sessionId: id,
            api: pinnedApi,
          }) ?? defaultVault;

        const idleTtlMs =
          input.ephemeralIdleTtlMs ??
          brokerBrowserCustody()?.defaultEphemeralIdleTtlMs ??
          DEFAULT_EPHEMERAL_IDLE_TTL_MS;
        const activePins = new Set<string>();
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        let cleanedUp = false;

        const clearIdleTimer = (): void => {
          if (idleTimer !== null) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
        };

        const finalizeSession = (
          finalizeReason: string,
          options: { readonly revokeRemote?: boolean } = {},
        ): Promise<void> => {
          if (finalizePromise !== null) return finalizePromise;
          finalizePromise = (async () => {
            cleanedUp = true;
            deferredDisconnect = false;
            clearIdleTimer();
            clearDeferredCleanupTimer();
            this.deferredTakeoverCleanups.delete(id);
            const bridgeEntry = this.replBridges.get(id);
            if (bridgeEntry !== undefined) {
              this.replBridges.delete(id);
            }
            // Run remote revocation (bounded) concurrently with local teardown so
            // a stalled API revoke request never delays stopping the live share
            // or releasing the Chrome driver.
            const revokeTask = this.takeoverCoordinator
              .completeForSession(id, {
                revoke: options.revokeRemote !== false,
                reason: finalizeReason,
              })
              .catch(() => undefined);
            const localTeardown = (async () => {
              replBridgeRef?.close(finalizeReason);
              activePins.clear();
              unbindGate();
              defaultVault.cleanup();
              await liveShareProvider.stopShare().catch(() => undefined);
              await persistOwnedProfileCookies();
              await releaseDriver();
            })();
            await Promise.allSettled([localTeardown, revokeTask]);
          })();
          return finalizePromise;
        };
        finalizeSessionRef = finalizeSession;

        const cleanup = (cleanupReason = "broker_shutdown"): void => {
          void finalizeSession(cleanupReason);
        };

        const armIdleTimer = (): void => {
          if (!isEphemeral || cleanedUp || deferredDisconnect) return;
          clearIdleTimer();
          if (activePins.size > 0) return;
          idleTimer = setTimeout(() => {
            idleTimer = null;
            if (cleanedUp || deferredDisconnect || activePins.size > 0) return;
            void finalizeSession("ephemeral_idle_reaped");
            void this.authority.expireSession(id).catch(() => undefined);
          }, idleTtlMs);
          idleTimer.unref();
        };

        const readSessionIdentities = async (signal: AbortSignal) => {
          if (isEphemeral) {
            return buildProfileProviderIdentities({
              profile: null,
              ephemeral: true,
              googleAccounts: [],
              githubUsernames: [],
            });
          }
          const refreshedProfiles = (
            await this.resolveDurableProfile({ ephemeral: false }, sessionAccountId)
          ).profiles;
          const signInRecord =
            profileDir !== undefined ? await readProfileSignInRecord(profileDir) : null;
          const raw =
            typeof driver.readProviderIdentities === "function"
              ? await driver.readProviderIdentities(signal, this.config.providerIdentityOrigins)
              : { google: [], github: [], activeGitHubUsername: null };
          return buildProfileProviderIdentities({
            profile: activeProfileName,
            ephemeral: false,
            googleAccounts: raw.google,
            githubUsernames: raw.github,
            activeGitHubUsername: raw.activeGitHubUsername ?? null,
            preferredGoogleEmail: signInRecord?.defaultGoogleEmail ?? null,
            preferredGitHubUsername: signInRecord?.defaultGitHubUsername ?? null,
            ...(signInRecord?.googleSignIns !== undefined
              ? { googleSignIns: signInRecord.googleSignIns }
              : {}),
            ...(signInRecord?.githubSignIns !== undefined
              ? { githubSignIns: signInRecord.githubSignIns }
              : {}),
            profiles: refreshedProfiles,
          });
        };

        // Google profile values for `page.fillIdentity`, cached per account for
        // this session. Values stay in the broker; only status reaches callers.
        const googleProfileCache = new Map<string, GoogleProfileIdentity>();
        const resolveSessionGoogleProfile = async (
          request: { readonly account?: string },
          signal: AbortSignal,
        ): Promise<GoogleProfileLookup> => {
          if (isEphemeral) return { status: "unavailable", reason: "ephemeral_context" };
          // Explicit accounts and the default choice never share a cache key.
          const requestKey =
            request.account !== undefined
              ? `account:${request.account.trim().toLowerCase()}`
              : "default";
          const cached = googleProfileCache.get(requestKey);
          if (cached !== undefined) return { status: "ok", profile: cached, complete: true };
          if (
            typeof driver.readProviderIdentities !== "function" ||
            typeof driver.readGoogleProfileIdentity !== "function"
          ) {
            return { status: "unavailable", reason: "profile_unreadable" };
          }
          const raw = await driver
            .readProviderIdentities(signal, this.config.providerIdentityOrigins)
            .catch(() => null);
          if (raw === null) return { status: "unavailable", reason: "profile_unreadable" };
          const signInRecord =
            profileDir !== undefined ? await readProfileSignInRecord(profileDir) : null;
          const selected = selectGoogleProfileAccount({
            accounts: raw.google,
            ...(request.account !== undefined ? { requested: request.account } : {}),
            preferredEmail: signInRecord?.defaultGoogleEmail ?? null,
            ...(signInRecord?.googleSignIns !== undefined
              ? { signIns: signInRecord.googleSignIns }
              : {}),
          });
          if (!selected.ok) return { status: "unavailable", reason: selected.reason };
          const accountKey = `account:${selected.account.email.toLowerCase()}`;
          const known = googleProfileCache.get(accountKey);
          const lookup: GoogleProfileLookup =
            known !== undefined
              ? { status: "ok", profile: known, complete: true }
              : await driver.readGoogleProfileIdentity(selected.account, signal, {
                  ...(this.config.providerIdentityOrigins?.myAccountOrigin !== undefined
                    ? { myAccountOrigin: this.config.providerIdentityOrigins.myAccountOrigin }
                    : {}),
                });
          if (lookup.status === "ok" && lookup.complete) {
            googleProfileCache.set(accountKey, lookup.profile);
            googleProfileCache.set(requestKey, lookup.profile);
          }
          return lookup;
        };

        const readSessionGmail: GmailVerificationReader = async (kind, origin, options, signal) => {
          const inboxOtpAllowed = await this.isAccountInboxOtpAllowed(
            sessionApi,
            sessionAccountId ?? undefined,
            signal,
          );
          if (!inboxOtpAllowed) {
            return { status: "disabled" };
          }
          let effectiveOptions = options;
          if (
            options.accounts === undefined &&
            profileDir !== undefined &&
            typeof driver.readProviderIdentities === "function"
          ) {
            const signInRecord = await readProfileSignInRecord(profileDir);
            if (
              signInRecord?.defaultGoogleEmail !== undefined ||
              signInRecord?.googleSignIns !== undefined
            ) {
              const raw = await driver
                .readProviderIdentities(signal, this.config.providerIdentityOrigins)
                .catch(() => null);
              if (raw !== null && raw.google.length > 0) {
                const accounts = buildProfileProviderIdentities({
                  profile: activeProfileName,
                  ephemeral: false,
                  googleAccounts: raw.google,
                  githubUsernames: [],
                  preferredGoogleEmail: signInRecord.defaultGoogleEmail ?? null,
                  ...(signInRecord.googleSignIns !== undefined
                    ? { googleSignIns: signInRecord.googleSignIns }
                    : {}),
                }).google;
                effectiveOptions = { ...options, accounts };
              }
            }
          }
          return await driver.readGmailVerification(kind, origin, effectiveOptions, signal);
        };

        const replBridge = new ReplBrokerBridge({
          authority: this.authority,
          sessionId: id,
          principal,
          driver: sessionView,
          vault: vaultProvider,
          ...(!isEphemeral
            ? { gmail: { contextId: landed.handle.contextId, read: readSessionGmail } }
            : {}),
          identities: {
            contextId: landed.handle.contextId,
            read: readSessionIdentities,
          },
          googleProfile: {
            contextId: landed.handle.contextId,
            resolve: resolveSessionGoogleProfile,
          },
          captureDestination: resolvedDest.destination,
          captureDestinationExplicit: resolvedDest.explicit,
          ...(resolvedDest.sink !== undefined ? { callerCaptureSink: resolvedDest.sink } : {}),
          ...(input.restrictedObserve === true ? { restrictedObserve: true } : {}),
          liveShare: liveShareProvider,
          onPinSession: (kind, pinId) => {
            const key = `${kind}:${pinId ?? randomUUID()}`;
            activePins.add(key);
            clearIdleTimer();
            return () => {
              activePins.delete(key);
              armIdleTimer();
            };
          },
          onTouchSession: () => {
            armIdleTimer();
          },
          ...(input.ephemeralIdleTtlMs !== undefined
            ? { defaultEphemeralIdleTtlMs: input.ephemeralIdleTtlMs }
            : {}),
          getAccountId: () => sessionAccountId,
          notifyHeightenedAuth: async (payload, signal) => {
            if (sessionApi === null) return undefined;
            return await sessionApi.notifyHeightenedAuth(payload, signal);
          },
          acquireCoordinatedTakeover: async (takeoverInput, signal) => {
            const baseProfileKey = isEphemeral
              ? `ephemeral:${id}`
              : resolvedProfileDir !== undefined
                ? profilePathIdentity(resolvedProfileDir)
                : `isolated:${id}`;
            const scopedProfileKey =
              takeoverInput.isolatedContextId !== undefined
                ? `${baseProfileKey}::ctx:${takeoverInput.isolatedContextId}`
                : baseProfileKey;
            return await this.takeoverCoordinator.acquireOrCoalesce({
              accountId: sessionAccountId ?? "local",
              profileId: scopedProfileKey,
              sessionId: takeoverInput.sessionId,
              realOrigin: takeoverInput.realOrigin,
              service: takeoverInput.service,
              ...(takeoverInput.quotedReason !== undefined
                ? { quotedReason: takeoverInput.quotedReason }
                : {}),
              notifyChannel: takeoverInput.notifyChannel,
              api: sessionApi,
              startShare: takeoverInput.startShare,
              ...(signal !== undefined ? { signal } : {}),
            });
          },
          notifyHumanTakeover: async (takeoverInput, signal) => {
            if (sessionApi === null) return undefined;
            const baseProfileKey = isEphemeral
              ? `ephemeral:${id}`
              : resolvedProfileDir !== undefined
                ? profilePathIdentity(resolvedProfileDir)
                : `isolated:${id}`;
            return await this.takeoverCoordinator.registerOrCoalesce({
              accountId: sessionAccountId ?? "local",
              profileId: baseProfileKey,
              sessionId: takeoverInput.sessionId,
              realOrigin: takeoverInput.realOrigin,
              service: takeoverInput.service,
              upstreamTicketUrl: takeoverInput.upstreamTicketUrl,
              expiresAt: takeoverInput.expiresAt,
              ...(takeoverInput.quotedReason !== undefined
                ? { quotedReason: takeoverInput.quotedReason }
                : {}),
              notifyChannel: takeoverInput.notifyChannel,
              api: sessionApi,
              ...(signal !== undefined ? { signal } : {}),
            });
          },
          onShareStopped: async () => {
            const revokeTask = this.takeoverCoordinator
              .completeForSession(id, { revoke: true, reason: "share_stopped" })
              .catch(() => undefined);
            if (deferredDisconnect) {
              await Promise.allSettled([
                finalizeSession("share_stopped", { revokeRemote: false }),
                revokeTask,
              ]);
            } else {
              await revokeTask;
            }
          },
          ...(this.authority.ceremonyJournal !== undefined
            ? { journal: this.authority.ceremonyJournal }
            : {}),
        });
        replBridgeRef = replBridge;

        this.replBridges.set(id, {
          principal: { ...principal },
          bridge: replBridge,
          captureDestination: resolvedDest.destination,
          getAccountId: () => sessionAccountId,
          setAccountId: (nextAccountId) => {
            sessionAccountId = nextAccountId;
          },
          getTopOrigin: async () => {
            try {
              const info = await sessionView!.currentPage();
              currentUrl = info.url;
              return info.origin || null;
            } catch {
              return safeOriginFromUrl(currentUrl);
            }
          },
          setApi: (nextApi) => {
            sessionApi = nextApi;
          },
          setRelayAuth: (nextRelayAuth) => {
            sessionRelayAuth = nextRelayAuth;
          },
          cleanup,
          ceremonyDriver: driver,
          ceremonySessionView: sessionView,
          ...(ownedJournalProfileDir !== undefined
            ? { ceremonyProfileDir: ownedJournalProfileDir }
            : {}),
        });

        armIdleTimer();

        if (captchaOwnerAction !== undefined) {
          // Never fail the open over the hand-off; the owner action is still
          // reported below, just without a share link.
          captchaEscalation = await replBridge
            .escalateCaptchaOwnerAction(
              landed.handle,
              {
                kind: captchaOwnerAction.kind,
                reason: captchaOwnerAction.reason,
                pageUrl: landed.url,
                frameUrl: captchaOwnerAction.frameUrl,
                attempts: captchaOwnerAction.attempts,
                ...(captchaOwnerAction.detail !== undefined
                  ? { detail: captchaOwnerAction.detail }
                  : {}),
              },
              signal,
            )
            .catch(() => ({}));
        }

        return {
          targetId,
          deliverCredentials: input.deliverCredentials === true,
          invoke: async () => {
            throw new BrokerRefusal(
              "unknown_method",
              "Legacy command dispatch was removed in v2.0; use versioned broker RPC",
            );
          },
          close: async (reason) => {
            // If the MCP client disconnected while an active owner takeover
            // share is open, keep the share and browser tab alive until
            // handback, share end, or takeover expiry (bounded by TAKEOVER_MAX_TTL_MS).
            if (reason === "disconnect" && !this.shuttingDown && !cleanedUp) {
              const activeTakeover = this.takeoverCoordinator.getActiveForSession(id);
              const shareLive = liveShareProvider.isShareLive?.() === true;
              if (activeTakeover !== null || shareLive) {
                const remainingMs =
                  activeTakeover !== null
                    ? activeTakeover.expiresAtMs - Date.now()
                    : TAKEOVER_DEFAULT_TTL_MS;
                if (remainingMs > 0) {
                  const cappedByMaxTtl =
                    activeTakeover !== null && remainingMs > TAKEOVER_MAX_TTL_MS;
                  // Pad natural expiry slightly so teardown fires strictly after
                  // `expiresAt` and never races to overwrite an expired attempt.
                  const deferMs = cappedByMaxTtl ? TAKEOVER_MAX_TTL_MS : remainingMs + 25;
                  deferredDisconnect = true;
                  clearIdleTimer();
                  this.replBridges.delete(id);
                  this.deferredTakeoverCleanups.set(id, finalizeSession);
                  clearDeferredCleanupTimer();
                  deferredCleanupTimer = setTimeout(() => {
                    deferredCleanupTimer = null;
                    void finalizeSession("takeover_expired", { revokeRemote: cappedByMaxTtl });
                  }, deferMs);
                  deferredCleanupTimer.unref();
                  return true;
                }
              }
            }
            await finalizeSession(`session_close_${reason ?? "finish"}`);
            return true;
          },
          orphan: async () => undefined,
        };
      },
      async () => true,
      async () => undefined,
      requestSignal,
    );

    let captchaFrameHost: string | undefined;
    if (captchaOwnerAction !== undefined) {
      try {
        captchaFrameHost = new URL(captchaOwnerAction.frameUrl).hostname.toLowerCase() || undefined;
      } catch {
        captchaFrameHost = undefined;
      }
    }

    return {
      sessionId,
      observation: {
        session_id: sessionId,
        url: currentUrl,
        driver: "squirewright",
        ...(captchaOwnerAction !== undefined
          ? {
              status: "needs_owner_action" as const,
              needsOwnerAction: {
                status: "needs_owner_action" as const,
                reason: captchaOwnerAction.reason,
                kind: captchaOwnerAction.kind,
                attempts: captchaOwnerAction.attempts,
                frameUrl: captchaOwnerAction.frameUrl,
                ...(captchaFrameHost !== undefined ? { frameHost: captchaFrameHost } : {}),
                ...(captchaOwnerAction.detail !== undefined
                  ? { detail: captchaOwnerAction.detail }
                  : {}),
                ...(captchaEscalation.shareUrl !== undefined
                  ? { shareUrl: captchaEscalation.shareUrl, expiresAt: captchaEscalation.expiresAt }
                  : {}),
              },
              needs_user: {
                wall: captchaOwnerAction.reason,
                reason: captchaOwnerAction.reason,
                kind: captchaOwnerAction.kind,
                frame_url: captchaOwnerAction.frameUrl,
                ...(captchaFrameHost !== undefined ? { frame_host: captchaFrameHost } : {}),
                ...(captchaOwnerAction.detail !== undefined
                  ? { detail: captchaOwnerAction.detail }
                  : {}),
                ...(captchaEscalation.shareUrl !== undefined
                  ? { share_url: captchaEscalation.shareUrl }
                  : {}),
              },
            }
          : captchaVisionChallenge !== undefined
            ? {
                status: "captcha_vision_challenge" as const,
                captchaVisionChallenge,
              }
            : {}),
        broker: { targetId, pid: process.pid },
      },
    };
  }

  /** close: finish an owned browser session. */
  async closeSession(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
    _requestId?: string,
  ): Promise<CloseResult> {
    const input = closeSchema.parse(params);
    const closed = await this.authority.close(principal, input.sessionId);
    return { closed, result: { closed } };
  }

  async disconnect(principal: BrokerPrincipal, explicit = false): Promise<void> {
    for (const [sessionId, entry] of this.replBridges.entries()) {
      if (
        entry.principal.clientId === principal.clientId &&
        !this.authority.isHandedOff(sessionId)
      ) {
        entry.bridge.onWorkerDisconnect(
          explicit ? "client_disconnected_explicitly" : "client_disconnected_post_submit",
        );
      }
    }
    for (const [key, request] of this.requestControllers) {
      if (request.principalId !== principal.clientId) continue;
      request.controller.abort(new BrokerRefusal("cancelled", "Connection retired"));
      this.requestControllers.delete(key);
    }
    await this.authority.disconnect(principal, explicit);
    this.apis.delete(principal.clientId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const deferred = [...this.deferredTakeoverCleanups.values()];
    this.deferredTakeoverCleanups.clear();
    await Promise.allSettled(deferred.map((finalize) => finalize("broker_shutdown")));
    for (const entry of this.replBridges.values()) {
      entry.bridge.close("broker_shutdown");
      entry.cleanup?.();
    }
    this.replBridges.clear();
    for (const request of this.requestControllers.values())
      request.controller.abort(new BrokerRefusal("broker_lost", "Broker is shutting down"));
    await this.authority.shutdown();
    if (this.fallbackCustody !== undefined) {
      await this.fallbackCustody.close().catch(() => undefined);
      this.fallbackCustody = undefined;
    }
    if (this.ownsUnlockCoordinator) {
      this.vaultUnlockCoordinator.clear();
    }
    await this.shareGateway.close().catch(() => undefined);
    this.ownedJournal?.close();
  }
}
