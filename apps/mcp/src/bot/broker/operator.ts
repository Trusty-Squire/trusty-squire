import {
  constants,
  generateKeyPairSync,
  privateDecrypt,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getDomain } from "tldts";
import { brokerNotifier } from "./transport.js";
import { withBrokerAdmission } from "./admission-context.js";
import { brokerBrowserCustody } from "./custody.js";
import { z } from "zod";
import { ApiCallError, ApiClient, type ApiClientConfig } from "../../api-client.js";
import { setServingAccountId } from "../../session-guard.js";
import { buildBrokerToolRegistry, findTool } from "../../tools/index.js";
import {
  audit,
  finishProvisionSession,
  forceFinishProvisionSession,
  sessionForCall,
  withProvisionSessionCall,
} from "../session/lifecycle.js";
import {
  preparePublicOAuthLoginTarget,
  withPreparedOAuthLoginTarget,
  type PreparedOAuthLoginTarget,
} from "../provision-session.js";
import { BrokerAuthority, type BrokerPrincipal } from "./authority.js";
import type { CeremonyGate } from "./ceremony-gate.js";
import { CeremonyJournal } from "./ceremony-journal.js";
import { BrokerRefusal } from "./refusal.js";
import {
  assertProfileAccountBinding,
  DEFAULT_EPHEMERAL_IDLE_TTL_MS,
  MAX_EPHEMERAL_IDLE_TTL_MS,
} from "./runtime.js";
import type { BrokerTransportPort } from "./transport.js";
import { provenPreDispatchMutationFailure } from "../mutation-dispatch-evidence.js";
import {
  hasActiveOperateShare,
  shareOperateSession,
  stopOperateShare,
  stopOperateShareAndWait,
  withAgentShareControl,
} from "../live-share.js";
import { currentProfileDir, resolveNamedProfileDir } from "../profile.js";
import { profilePathIdentity } from "../profile-path.js";
import { attachOperatorRequestAbort, withOperatorRequestContext } from "../request-cancellation.js";
import {
  canonicalProxyKey,
  createOpaqueBrowserDriver,
  createSquirewrightLiveShareProvider,
  peekStickyProxyForProfile,
  resolveDriverBackendKind,
  SquirewrightDriver,
  SquirewrightSessionView,
  type DriverBackendKind,
  type OpaquePageInfo,
  type ReplDriverBackend,
  type SquirewrightLaunchOptions,
  type Tier1CaptchaOptions,
} from "../driver/index.js";
import {
  executeCardReleaseApproval,
  type PendingApprovalWait,
  type ReleasedCardApproval,
} from "../card-release-approval.js";
import type { CheckoutCard } from "../checkout.js";
import {
  ReplBrokerBridge,
  assertSafeVaultFetchUrl,
  type ReplLiveShareProvider,
  type ReplVaultProvider,
  type VaultApprovalDecision,
  type VaultApprovalRequest,
  type VaultCardSecret,
} from "../repl/broker-bridge.js";
import {
  MACOS_MESSAGES_OTP_ACCOUNT_ID_ENV,
  MACOS_MESSAGES_OTP_ACCOUNT_IDENTIFIERS_ENV,
  MACOS_MESSAGES_OTP_DB_PATH_ENV,
  MACOS_MESSAGES_OTP_TRUSTED_SENDERS_ENV,
  MacOsMessagesOtpError,
  MacOsMessagesOtpHelper,
  defaultMacOsMessagesDbPath,
  isMacOsMessagesOtpEnvEnabled,
  parseTrustedSenderOriginsEnv,
  type AmbiguousOtpCandidate,
  type MacOsMessagesOtpConfig,
} from "../otp/index.js";
import { replRpcMethodSchema } from "../repl/protocol.js";
import {
  BROKER_CAPABILITIES,
  type BrokerAccount,
  type BrokerRpcResponse,
  type CloseResult,
  type CommandResult,
  type HandoffResult,
  type OpenResult,
  type ResumeResult,
} from "./protocol.js";

class DeliveredPreDispatchFailure {
  constructor(readonly error: "stale_ref") {}
}

function maskSessionOutput<T>(
  session: { browser: { maskOperatorOutput?: (value: T) => T } },
  value: T,
): T {
  const mask = session.browser.maskOperatorOutput;
  return typeof mask === "function" ? mask.call(session.browser, value) : value;
}

const commandSchema = z
  .object({
    sessionId: z.string().min(1),
    name: z.string(),
    args: z.record(z.unknown()),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
      })
      .optional(),
    deliverCredentials: z.literal(true).optional(),
  })
  .strict();
// The tool's own input schema stays the single validator (exactly as before
// the collapse); the open request only names the three launch fields plus
// the connect ceremony's own marker. `ceremony` is the ONE new field
// (captain ruling 031): it is set only by the connect ceremony
// (google-login.ts) — the agent-facing `operate_start` schema has no such
// field, and no forwarder path can inject it.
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
    initialObservation: z.literal("drive").optional(),
    repl: z.boolean().optional(),
    ceremony: z.boolean().optional(),
    account: z
      .object({
        accountId: z.string().min(1),
        agentSessionToken: z.string().min(1),
        apiBaseUrl: z.string().min(1),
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
      })
      .optional(),
  })
  .strict();

/**
 * Reuse exact vault allowlist semantics (`packages/vault/src/credential-vault.ts`):
 * bare hosts match strictly; `*.domain` admits both the apex `domain` and its
 * subdomains when `domain` is a valid registrable domain (not a public suffix).
 */
export function hostAllowedByCredential(
  targetHost: string,
  allowedHosts: readonly string[],
): boolean {
  const normalizedTarget = targetHost.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase().replace(/\.$/, "");
    if (entry.length === 0) return false;
    if (entry === normalizedTarget) return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(2);
      return (
        getDomain(suffix, { allowPrivateDomains: true }) !== null &&
        (normalizedTarget === suffix || normalizedTarget.endsWith(`.${suffix}`))
      );
    }
    return false;
  });
}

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

const LOGIN_IDENTIFIER_FIELD_PRIORITY = [
  "login",
  "username",
  "email",
  "user",
  "identifier",
] as const;

export function selectLoginBrowserFillFields(fieldNames?: readonly string[]): string[] {
  if (fieldNames === undefined || fieldNames.length === 0) {
    return ["login", "password"];
  }
  const available = new Set(fieldNames);
  const selected: string[] = [];
  const identifier = LOGIN_IDENTIFIER_FIELD_PRIORITY.find((name) => available.has(name));
  if (identifier !== undefined) {
    selected.push(identifier);
  }
  if (available.has("password")) {
    selected.push("password");
  }
  if (selected.length > 0) {
    return selected;
  }
  return ["login", "password"];
}

// Kept safely under the 15s default REPL turn wall timeout so a resumed
// `vault.grant` returns `approval_pending` cleanly (keeping the session alive)
// instead of hitting `turn_timeout` while a human is still approving on their phone.
const DEFAULT_REPL_APPROVAL_POLL_BUDGET_MS = 10_000;

export type CardReleaseOverrides = Parameters<typeof executeCardReleaseApproval>[3];

function createBrokerApiVaultProvider(
  getApi: () => ApiClient | null,
  options: {
    getCurrentUrl?: () => string;
    cardReleaseOverrides?: Partial<CardReleaseOverrides>;
    resolveMacOsMessagesOtpHelper?: () => MacOsMessagesOtpHelper | null;
    otpApprovalHandler?: (request: VaultApprovalRequest) => Promise<VaultApprovalDecision>;
  } = {},
): ReplVaultProvider & { cleanup(): void } {
  const pendingPaymentWaits = new Map<string, PendingApprovalWait>();
  const releasedCards = new Map<
    string,
    {
      cardId: string;
      checkout: ReleasedCardApproval["checkout"];
      mandateId?: string;
      secret: VaultCardSecret;
      expiresAt: number;
    }
  >();

  const resolveCredentialSelector = async (
    api: ApiClient,
    credentialId: string,
  ): Promise<{
    reference?: string;
    service?: string;
    allowedHosts?: readonly string[];
    fieldNames?: readonly string[];
  }> => {
    if (credentialId.startsWith("vault://")) {
      const listed = await api.listCredentials().catch(() => null);
      const matched = listed?.credentials.find((c) => c.reference === credentialId);
      return {
        reference: credentialId,
        ...(matched !== undefined
          ? { allowedHosts: matched.allowed_hosts, fieldNames: matched.field_names }
          : {}),
      };
    }
    const listed = await api.listCredentials().catch(() => null);
    if (listed !== null) {
      const needle = credentialId.toLowerCase();
      const matched = listed.credentials.find(
        (c) =>
          c.reference === credentialId ||
          c.id === credentialId ||
          c.label.toLowerCase() === needle ||
          (c.service !== null && c.service.toLowerCase() === needle),
      );
      if (matched !== undefined) {
        return {
          reference: matched.reference,
          allowedHosts: matched.allowed_hosts,
          fieldNames: matched.field_names,
        };
      }
    }
    return { service: credentialId };
  };

  return {
    cleanup: () => {
      pendingPaymentWaits.clear();
      releasedCards.clear();
    },
    list: async (filter) => {
      const api = getApi();
      if (api === null) return [];
      const res = await api.listCredentials().catch(() => ({ credentials: [] }));
      return res.credentials
        .filter((c) => {
          const svc = (c.service ?? c.label ?? "").toLowerCase();
          if (filter?.service !== undefined && !svc.includes(filter.service.toLowerCase())) {
            return false;
          }
          if (filter?.origin !== undefined) {
            const needle = filter.origin.toLowerCase();
            const hosts = [...c.login_hosts, ...(c.signin_url ? [c.signin_url] : [])];
            if (!hosts.some((h) => h.toLowerCase().includes(needle))) return false;
          }
          return true;
        })
        .map((c) => ({
          id: c.id ?? c.reference,
          service: c.service ?? c.label,
          kind: c.type === "login" || c.auth_strategy === "username_password" ? "login" : "api_key",
          origins: [...c.login_hosts, ...(c.signin_url ? [c.signin_url] : [])],
        }));
    },
    cards: async () => {
      const api = getApi();
      if (api === null) return [];
      const cards = await api.listPaymentCards().catch(() => []);
      return cards.map((card) => ({
        cardId: card.id,
        brand: card.brand ?? "card",
        last4: card.last4 ?? "",
        expMonth: "",
        expYear: "",
        ...(card.label.length > 0 ? { label: card.label } : {}),
      }));
    },
    resolveLoginSecret: async (credentialId, topOrigin) => {
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.login",
        );
      }
      const selector = await resolveCredentialSelector(api, credentialId);
      const requestedFields = selectLoginBrowserFillFields(selector.fieldNames);
      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const requestBrowserFill = async (fields: string[]) =>
        await api.browserFillCredential({
          ...(selector.reference !== undefined ? { reference: selector.reference } : {}),
          ...(selector.service !== undefined ? { service: selector.service } : {}),
          current_host: topOrigin,
          fields,
          encrypted_response_public_key: publicKey,
        });
      try {
        let response: { reference: string; encrypted_fields: Record<string, string> };
        try {
          response = await requestBrowserFill(requestedFields);
        } catch (firstErr) {
          // Only fall back when field_names was unavailable from listCredentials()
          // and the server reported missing_fields for the guessed identifier name.
          if (
            selector.fieldNames !== undefined ||
            !(firstErr instanceof ApiCallError) ||
            firstErr.code !== "missing_fields"
          ) {
            throw firstErr;
          }
          let recovered: { reference: string; encrypted_fields: Record<string, string> } | null =
            null;
          for (const fallbackId of ["username", "email", "user", "identifier"]) {
            try {
              recovered = await requestBrowserFill([fallbackId, "password"]);
              break;
            } catch (retryErr) {
              if (!(retryErr instanceof ApiCallError) || retryErr.code !== "missing_fields") {
                throw retryErr;
              }
            }
          }
          if (recovered === null) throw firstErr;
          response = recovered;
        }
        const decrypted: Record<string, string> = {};
        for (const [field, encrypted] of Object.entries(response.encrypted_fields)) {
          decrypted[field] = privateDecrypt(
            {
              key: privateKey,
              padding: constants.RSA_PKCS1_OAEP_PADDING,
              oaepHash: "sha256",
            },
            Buffer.from(encrypted, "base64"),
          ).toString("utf8");
        }
        const password = decrypted.password;
        if (typeof password !== "string" || password.length === 0) {
          return null;
        }
        const username =
          decrypted.login ??
          decrypted.username ??
          decrypted.email ??
          decrypted.user ??
          decrypted.identifier ??
          "";
        return { username, password };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_login_failed", err.message);
        }
        throw err;
      }
    },
    resolveOtpSecret: async (sourceId, topOrigin, context) => {
      const requestedChannel = context?.channel;
      if (requestedChannel === "email" || requestedChannel === "totp") {
        throw new BrokerRefusal(
          "vault_otp_not_supported",
          `OTP channel "${requestedChannel}" is not supported by the default broker vault provider`,
        );
      }

      const helper = options.resolveMacOsMessagesOtpHelper?.() ?? null;
      if (helper !== null) {
        try {
          const match = await helper.resolveOtp({
            origin: topOrigin,
            ...(sourceId !== undefined ? { sourceId } : {}),
            ...(context?.accountId !== undefined ? { accountId: context.accountId } : {}),
            ...(context?.service !== undefined ? { service: context.service } : {}),
            ...(context?.challengeStart !== undefined
              ? { challengeStart: context.challengeStart }
              : {}),
            ...(context?.timeoutMs !== undefined ? { timeoutMs: context.timeoutMs } : {}),
            ...(context?.ownerApprovedSelection !== undefined
              ? { ownerApprovedSelection: context.ownerApprovedSelection }
              : {}),
            ...(context?.signal !== undefined ? { signal: context.signal } : {}),
          });
          return {
            code: match.code,
            messageId: match.messageId,
            senderLabel: match.senderLabel,
            receivedAtMs: match.receivedAtMs,
            markDelivering: match.markDelivering,
            commit: match.commit,
            release: match.release,
          };
        } catch (err) {
          if (
            err instanceof MacOsMessagesOtpError &&
            err.code === "ambiguous_match" &&
            err.candidates !== undefined
          ) {
            const notifyUser = brokerNotifier();
            await notifyUser
              ?.(err.message, {
                code: "ambiguous_match",
                candidates: err.candidates,
              })
              .catch(() => undefined);
          }
          throw err;
        }
      }

      if (
        !isMacOsMessagesOtpEnvEnabled() &&
        (requestedChannel === "macos_messages" || sourceId === "macos_messages")
      ) {
        throw new MacOsMessagesOtpError(
          "otp_opt_in_required",
          "macOS Messages OTP reading is disabled by default. Opt in explicitly via TRUSTY_SQUIRE_MACOS_MESSAGES_OTP=1 (or broker config) and grant macOS Full Disk Access.",
        );
      }

      throw new BrokerRefusal(
        "vault_otp_not_supported",
        "vault.otp is not supported by the default broker vault provider",
      );
    },
    requestApproval: async (request) => {
      if (request.kind === "otp") {
        if (options.otpApprovalHandler === undefined) {
          throw new BrokerRefusal(
            "approval_kind_not_supported",
            "Authenticated owner OTP selection handler is not configured on this broker",
          );
        }
        return await options.otpApprovalHandler(request);
      }
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.grant",
        );
      }
      if (request.kind !== "payment") {
        throw new BrokerRefusal(
          "approval_kind_not_supported",
          `Default broker vault provider only supports payment passkey approvals (got ${request.kind})`,
        );
      }
      const detail = request.detail ?? {};
      const resumeFrom = pendingPaymentWaits.get(request.approvalId);
      if (request.explicitApprovalId === true && resumeFrom === undefined) {
        throw new BrokerRefusal(
          "approval_not_found",
          `No pending payment approval ${request.approvalId} is active in this session`,
        );
      }
      const merchant =
        typeof detail.merchant === "string" && detail.merchant.trim().length > 0
          ? detail.merchant.trim()
          : resumeFrom !== undefined
            ? resumeFrom.checkout.merchant
            : new URL(request.topOrigin).hostname;
      const rawAmount =
        typeof detail.amountCents === "number"
          ? detail.amountCents
          : typeof detail.amount_cents === "number"
            ? detail.amount_cents
            : resumeFrom?.checkout.amount_cents;
      const currency =
        typeof detail.currency === "string" && /^[A-Za-z]{3}$/.test(detail.currency)
          ? detail.currency.toUpperCase()
          : resumeFrom?.checkout.currency;
      const cardRef =
        typeof detail.cardId === "string" && detail.cardId.trim().length > 0
          ? detail.cardId.trim()
          : typeof detail.card_ref === "string" && detail.card_ref.trim().length > 0
            ? detail.card_ref.trim()
            : (resumeFrom?.cardRef ?? resumeFrom?.boundCardRef ?? undefined);
      const item =
        typeof detail.item === "string" && detail.item.trim().length > 0
          ? detail.item.trim()
          : resumeFrom?.item;
      const reason =
        typeof detail.reason === "string" && detail.reason.trim().length > 0
          ? detail.reason.trim()
          : resumeFrom?.reason;
      if (
        rawAmount === undefined ||
        !Number.isInteger(rawAmount) ||
        rawAmount < 0 ||
        currency === undefined ||
        cardRef === undefined ||
        item === undefined ||
        reason === undefined
      ) {
        throw new BrokerRefusal(
          "invalid_arguments",
          "Payment vault.grant requires detail: { merchant, amountCents, currency, cardId, item, reason }",
        );
      }
      const notifyUser = brokerNotifier();
      let releasedCard: CheckoutCard | null = null;
      let filledApproval: ReleasedCardApproval | null = null;
      const pollBudgetMs =
        typeof detail.pollBudgetMs === "number" && detail.pollBudgetMs >= 0
          ? detail.pollBudgetMs
          : DEFAULT_REPL_APPROVAL_POLL_BUDGET_MS;

      let releaseResult: Record<string, unknown>;
      try {
        releaseResult = await executeCardReleaseApproval(
          {
            merchant,
            amount_cents: rawAmount,
            currency,
            card_ref: cardRef,
            item,
            reason,
          },
          api,
          {
            injectCardFields: async (card) => {
              releasedCard = { ...card, billing: { ...card.billing } };
            },
            currentUrl: () => options.getCurrentUrl?.() ?? request.topOrigin,
          },
          {
            ...(options.cardReleaseOverrides ?? {}),
            ...(request.signal !== undefined ? { signal: request.signal } : {}),
            ...(resumeFrom !== undefined
              ? { resumeFrom, requiredApprovalId: resumeFrom.approval_id }
              : {}),
            pollBudgetMs,
            surfaceApprovalUrl: async (url) => {
              await notifyUser?.(`Approve this purchase on your phone: ${url}`, {
                approval_url: url,
              });
            },
            onApprovalPending: (state) => {
              pendingPaymentWaits.set(state.approval_id, state);
            },
            onApprovalTerminal: () => {
              if (resumeFrom !== undefined) {
                pendingPaymentWaits.delete(resumeFrom.approval_id);
              }
            },
            onCardFilled: (pending) => {
              filledApproval = pending;
            },
          },
        );
      } catch (err) {
        if (err instanceof BrokerRefusal) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("purchase terms do not match")) {
          throw new BrokerRefusal("checkout_terms_mismatch", msg);
        }
        throw err;
      }

      if (releasedCard === null || filledApproval === null) {
        const status =
          typeof releaseResult.status === "string" ? releaseResult.status : "approval_denied";
        const approvalUrl =
          typeof releaseResult.approval_url === "string" ? releaseResult.approval_url : undefined;
        const pendingId =
          typeof releaseResult.approval_id === "string" ? releaseResult.approval_id : undefined;
        const isPending = status === "approval_pending";
        const message =
          isPending && approvalUrl !== undefined
            ? `Payment approval pending (${pendingId ?? request.approvalId}): ${approvalUrl}`
            : `Payment approval did not complete (${status})`;
        return {
          approved: false,
          ...(isPending ? { pending: true } : {}),
          ...(pendingId !== undefined ? { approvalId: pendingId } : {}),
          ...(approvalUrl !== undefined ? { approvalUrl } : {}),
          code: status,
          message,
        };
      }

      const card = releasedCard as CheckoutCard;
      const approved = filledApproval as ReleasedCardApproval;
      pendingPaymentWaits.delete(approved.approval_id);
      releasedCards.set(approved.approval_id, {
        cardId: approved.card_ref,
        checkout: { ...approved.checkout },
        ...(approved.mandate_id !== undefined ? { mandateId: approved.mandate_id } : {}),
        secret: {
          pan: card.pan,
          cvv: card.cvv,
          expMonth: card.exp_month,
          expYear: card.exp_year,
          holder: card.name,
        },
        expiresAt: approved.deadline ?? Date.now() + 5 * 60_000,
      });
      return {
        approved: true,
        approvalId: approved.approval_id,
        approvalUrl: approved.approval_url,
        checkoutTerms: {
          merchant: approved.checkout.merchant,
          origin: approved.checkout.checkout_origin,
          amountCents: approved.checkout.amount_cents,
          currency: approved.checkout.currency,
          cardId: approved.card_ref,
          ...(approved.mandate_id !== undefined ? { mandateId: approved.mandate_id } : {}),
        },
      };
    },
    resolveCardSecret: async (cardId, approvalId) => {
      const entry = releasedCards.get(approvalId);
      if (entry === undefined) return null;
      if (Date.now() >= entry.expiresAt) {
        releasedCards.delete(approvalId);
        return null;
      }
      if (entry.cardId !== cardId) {
        releasedCards.delete(approvalId);
        return null;
      }
      // Single-use delivery: remove from broker memory once handed to the ceremony fill.
      releasedCards.delete(approvalId);
      return entry.secret;
    },
    capture: async (params) => {
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.capture",
        );
      }
      if (params.fields === undefined || Object.keys(params.fields).length === 0) {
        throw new BrokerRefusal(
          "invalid_arguments",
          "vault.capture requires non-empty fields to persist in the vault",
        );
      }
      let originHost: string;
      try {
        originHost = new URL(params.origin).hostname;
      } catch {
        throw new BrokerRefusal("invalid_arguments", `Invalid capture origin: ${params.origin}`);
      }
      try {
        const res = await api.storeCredential({
          service: params.name,
          fields: params.fields,
          type: params.kind,
          ...(params.kind === "login"
            ? {
                auth_strategy: "username_password" as const,
                signin_url: params.origin,
                login_hosts: [originHost],
              }
            : {
                ...(params.kind === "api_key" ? { auth_strategy: "api_key" as const } : {}),
                observed_hosts: [originHost],
              }),
        });
        return { entryId: res.reference, stored: true };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_capture_failed", err.message);
        }
        throw err;
      }
    },
    fetch: async (params) => {
      const parsedUrl = assertSafeVaultFetchUrl(params.url);
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.fetch",
        );
      }
      const selector = await resolveCredentialSelector(api, params.credentialId);
      if (
        selector.allowedHosts !== undefined &&
        (selector.allowedHosts.length === 0 ||
          !hostAllowedByCredential(parsedUrl.hostname, selector.allowedHosts))
      ) {
        throw new BrokerRefusal(
          "host_not_allowed",
          `Target host ${parsedUrl.hostname} is not on credential ${selector.reference ?? params.credentialId} allowed_hosts`,
        );
      }
      try {
        const useInput = {
          ...(selector.reference !== undefined ? { reference: selector.reference } : {}),
          ...(selector.service !== undefined ? { service: selector.service } : {}),
          http: {
            method: params.method ?? "GET",
            url: params.url,
            ...(params.headers !== undefined ? { headers: params.headers } : {}),
            ...(params.body !== undefined ? { body: params.body } : {}),
          },
        };
        const res =
          typeof api.fetchWithVaultProxy === "function"
            ? await api.fetchWithVaultProxy(useInput)
            : await api.useCredential(useInput);
        return {
          status: res.response.status,
          headers: res.response.headers,
          body: res.response.body,
          truncated: res.response.truncated,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_fetch_failed", err.message);
        }
        throw err;
      }
    },
    reveal: async (params) => {
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.reveal",
        );
      }
      try {
        if (params.approvalId === undefined) {
          const selector = await resolveCredentialSelector(api, params.ref);
          const started = await api.createCredentialFetchApproval({
            ...(selector.reference !== undefined ? { reference: selector.reference } : {}),
            ...(selector.service !== undefined ? { service: selector.service } : {}),
            ...(params.field !== undefined ? { field: params.field } : {}),
            reason: params.reason,
          });
          return {
            status: "approval_pending",
            approvalId: started.approval_id,
            approvalUrl: started.approval_url,
          };
        }
        const approval = await api.getCredentialFetchApproval(params.approvalId);
        if (approval.status === "pending") {
          return {
            status: "approval_pending",
            approvalId: approval.approval_id,
            approvalUrl: approval.approval_url,
          };
        }
        if (approval.status === "consumed" && approval.fields !== undefined) {
          if (params.field !== undefined) {
            const selected = approval.fields[params.field];
            if (typeof selected !== "string") {
              throw new BrokerRefusal(
                "field_not_found",
                `Credential does not contain field "${params.field}"`,
              );
            }
            return { status: "revealed", value: selected };
          }
          const entries = Object.values(approval.fields);
          if (entries.length === 1) {
            return { status: "revealed", value: entries[0]! };
          }
          throw new BrokerRefusal(
            "invalid_arguments",
            "vault.reveal requires `field` when a credential has multiple fields",
          );
        }
        return {
          status: "denied",
          code: `approval_${approval.status}`,
          message: `Reveal approval ${approval.approval_id} is ${approval.status}`,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_reveal_failed", err.message);
        }
        throw err;
      }
    },
  };
}

function remapSession(value: unknown, from: string, to: string): unknown {
  if (Array.isArray(value)) return value.map((item) => remapSession(item, from, to));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "session_id" && item === from ? to : remapSession(item, from, to),
      ]),
    );
  return value;
}

function isOperatorCommand(name: string): boolean {
  return name.startsWith("operate_") || name === "inject_card";
}

function needsAgentBrowserControl(name: string): boolean {
  return ![
    "operate_observe",
    "operate_screenshot",
    "operate_network",
    "operate_share",
    "operate_fetch_text",
    "operate_download",
  ].includes(name);
}

/** Derive the operate_start arguments an `open` request maps to. Exported for
 * tests: identity adoption is a behavior OF the ceremony open, not a flag of
 * its own — a ceremony open without an explicit proxy reuses `liveProxyUrl`
 * (whatever identity the shared browser is already live under), an explicit
 * proxy always wins, and a plain open stays bare. */
export function deriveOpenToolArgs(
  input: {
    serviceUrl: string;
    format?: "compact" | "full" | undefined;
    proxy?: string | undefined;
    ceremony?: boolean | undefined;
  },
  liveProxyUrl: string | undefined,
): Record<string, unknown> {
  const liveProxy = input.ceremony === true && input.proxy === undefined ? liveProxyUrl : undefined;
  return {
    service_url: input.serviceUrl,
    ...(input.format !== undefined ? { format: input.format } : {}),
    ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
    ...(input.proxy === undefined && liveProxy !== undefined ? { proxy: liveProxy } : {}),
  };
}

function closedResult(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    "closed" in value &&
    (value as { closed?: unknown }).closed === true
  );
}

/** Canonical mode-0600 path inside the broker's private 0700 state dir holding
 * the daemon's random per-run owner approval token for authenticated OTP selection. */
export function brokerOwnerApprovalTokenPath(profileDir: string): string {
  return join(dirname(profileDir), "otp-owner-approval.token");
}

const DEFAULT_PENDING_OTP_APPROVAL_TTL_MS = 10 * 60_000;

interface PendingOtpOwnerApproval {
  readonly approvalId: string;
  readonly principal: BrokerPrincipal;
  readonly accountId: string | null;
  readonly contextId: string;
  readonly pageId: string;
  readonly docGen: number;
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly frameId: string | null;
  readonly frameDocGen: number | null;
  readonly challengeStart: number;
  readonly recipientFieldKey: string;
  readonly candidates: readonly AmbiguousOtpCandidate[];
  status: "pending" | "approved" | "denied";
  selectedMessageId?: string;
  denyReason?: string;
  readonly createdAtMs: number;
}

const otpOwnerPendingSchema = z
  .object({
    ownerToken: z.string().min(1),
  })
  .strict();

const otpOwnerDecideSchema = z
  .object({
    ownerToken: z.string().min(1),
    approvalId: z.string().min(1),
    decision: z.enum(["approve", "deny"]),
    selectedMessageId: z.string().min(1).optional(),
    reason: z.string().min(1).max(256).optional(),
  })
  .strict();

/** Existing handlers run inside the broker with a per-call API client and
 * capability. The broker itself holds no account: an account is named by the
 * calls that act as one, so a machine that is still being enrolled can reach
 * the shared browser. */
export class OperatorBroker implements BrokerTransportPort {
  readonly authority: BrokerAuthority;
  private readonly ownedJournal?: CeremonyJournal;
  private readonly configuredOtpHelper?: MacOsMessagesOtpHelper;
  private readonly ownsConfiguredOtpHelper: boolean = false;
  private envOtpHelper: { cacheKey: string; helper: MacOsMessagesOtpHelper } | undefined;
  private readonly ownerApprovalToken: string = randomBytes(32).toString("hex");
  private readonly ownerApprovalTokenPath?: string;
  private readonly pendingOtpApprovals = new Map<string, PendingOtpOwnerApproval>();
  private readonly apis = new Map<string, Map<string, ApiClient>>();
  private readonly tools = buildBrokerToolRegistry();
  private readonly replBridges = new Map<
    string,
    {
      principal: BrokerPrincipal;
      bridge: ReplBrokerBridge;
      getAccountId: () => string | null;
      setAccountId: (accountId: string | null) => void;
      getTopOrigin: () => Promise<string | null>;
      setApi?: (api: ApiClient | null) => void;
      cleanup?: () => void;
    }
  >();
  private readonly requestControllers = new Map<
    string,
    { principalId: string; controller: AbortController }
  >();
  private readonly squirewrightCells = new Map<
    string,
    {
      launchPromise: Promise<SquirewrightDriver>;
      driver: SquirewrightDriver | null;
      refCount: number;
      background: boolean;
      proxyKey: string | null;
      initialPageClaimed: boolean;
    }
  >();
  private readonly legacyActiveProfiles = new Map<
    string,
    { count: number; endpoints: Map<symbol, string> }
  >();
  constructor(
    private readonly config: {
      registryBaseUrl: string;
      /** How the broker builds the API client for an account a call named.
       * The default is a real `ApiClient`; a caller-owned browser/session
       * harness supplies its own. */
      apiFactory?: (config: ApiClientConfig) => ApiClient;
      /** Optional durable SQLite WAL path for ceremony approval/submit journaling. */
      ceremonyJournalPath?: string;
      /**
       * Optional durable SQLite WAL path for the single-use OTP consumption ledger.
       * When omitted, defaults to `otp-ledger.wal.sqlite` alongside `ceremonyJournalPath`
       * so single-use consumption survives broker restarts.
       */
      otpLedgerPath?: string;
      ceremonyJournal?: CeremonyJournal;
      ceremonyGate?: CeremonyGate;
      cardReleaseOverrides?: Partial<CardReleaseOverrides>;
      /** Optional tunnel factory override for `page.share` / `live-share.ts` (defaults to `startQuickViewTunnel`). */
      shareTunnelFactory?: Parameters<typeof shareOperateSession>[1];
      /** Optional custom profiles root dir used for named profile validation/resolution. */
      profilesRootDir?: string;
      /** Optional default durable Chrome profile dir for non-ephemeral Squirewright REPL sessions (defaults to `currentProfileDir()`). */
      defaultProfileDir?: string;
      /** Select REPL driver backend ("patchright" default, or "squirewright" raw CDP). */
      driverBackend?: DriverBackendKind;
      /** Optional remote CDP endpoint for Squirewright (overrides `BOT_CDP_ENDPOINT`). */
      cdpEndpoint?: string;
      /** Optional egress geo prober override for proxied Squirewright launches. */
      squirewrightProbeEgressGeo?: SquirewrightLaunchOptions["probeEgressGeo"];
      /** Optional Tier-1 local CAPTCHA configuration for Squirewright sessions. */
      squirewrightCaptchaOptions?: Tier1CaptchaOptions;
      /** Optional headless override for Squirewright launches (e.g. headless CI testing headed-cell reuse). */
      squirewrightHeadless?: boolean;
      /** Optional factory used when `driverBackend === "squirewright"` opens a REPL session. */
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
      /** Optional opt-in macOS Messages OTP helper or config for `vault.otp`. */
      macosMessagesOtp?: MacOsMessagesOtpConfig | MacOsMessagesOtpHelper;
      /**
       * Verified broker-enrolled account ID used to bind the production
       * env-enabled macOS Messages OTP source to a single account.
       */
      boundAccountId?: string;
      /**
       * Optional mode-0600 file path where the broker writes its per-run
       * authenticated owner approval token (never exposed to REPL workers).
       */
      ownerApprovalTokenPath?: string;
      /**
       * Optional broker-side authenticated owner approval handler override for
       * `vault.grant({ kind: "otp" })`. When omitted, `OperatorBroker` uses its
       * built-in token-authenticated owner selection coordinator.
       */
      otpApprovalHandler?: (request: VaultApprovalRequest) => Promise<VaultApprovalDecision>;
      replVaultProviderFactory?: (ctx: {
        principal: BrokerPrincipal;
        sessionId: string;
        api: ApiClient | null;
      }) => ReplVaultProvider;
    },
  ) {
    let journal = config.ceremonyJournal;
    if (journal === undefined && config.ceremonyJournalPath !== undefined) {
      journal = new CeremonyJournal(config.ceremonyJournalPath);
      this.ownedJournal = journal;
    }
    const defaultOtpLedgerPath = this.resolveDefaultOtpLedgerPath(false);
    if (config.macosMessagesOtp instanceof MacOsMessagesOtpHelper) {
      this.configuredOtpHelper = config.macosMessagesOtp;
      this.ownsConfiguredOtpHelper = false;
    } else if (config.macosMessagesOtp !== undefined) {
      const ledgerPath =
        config.macosMessagesOtp.ledger === undefined &&
        config.macosMessagesOtp.ledgerPath === undefined
          ? defaultOtpLedgerPath
          : config.macosMessagesOtp.ledgerPath;
      this.configuredOtpHelper = new MacOsMessagesOtpHelper({
        ...config.macosMessagesOtp,
        ...(ledgerPath !== undefined ? { ledgerPath } : {}),
      });
      this.ownsConfiguredOtpHelper = true;
    }
    this.authority = new BrokerAuthority({
      ...(config.ceremonyGate !== undefined ? { ceremonyGate: config.ceremonyGate } : {}),
      ...(journal !== undefined ? { ceremonyJournal: journal } : {}),
    });
    if (
      config.ownerApprovalTokenPath !== undefined &&
      config.ownerApprovalTokenPath.trim().length > 0
    ) {
      const tokenPath = config.ownerApprovalTokenPath.trim();
      mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
      writeFileSync(tokenPath, this.ownerApprovalToken, { encoding: "utf8", mode: 0o600 });
      this.ownerApprovalTokenPath = tokenPath;
    }
  }

  private verifyOwnerApprovalToken(provided: string): void {
    const expectedBuf = Buffer.from(this.ownerApprovalToken, "utf8");
    const providedBuf = Buffer.from(provided, "utf8");
    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new BrokerRefusal(
        "permission_denied",
        "Valid broker owner approval token is required for OTP owner selection",
      );
    }
  }

  private pruneExpiredOtpApprovals(nowMs: number): void {
    for (const [id, entry] of this.pendingOtpApprovals) {
      if (nowMs - entry.createdAtMs > DEFAULT_PENDING_OTP_APPROVAL_TTL_MS) {
        this.pendingOtpApprovals.delete(id);
      }
    }
  }

  private async handleBuiltInOtpApproval(
    request: VaultApprovalRequest,
  ): Promise<VaultApprovalDecision> {
    const nowMs = Date.now();
    this.pruneExpiredOtpApprovals(nowMs);
    if (request.challengeStart === undefined || request.recipientFieldKey === undefined) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "OTP owner approval requires broker-verified challengeStart and recipientFieldKey",
      );
    }
    const requestAccountId = request.accountId ?? null;
    const requestFrameId = request.frameId ?? null;
    const requestFrameDocGen = request.frameDocGen ?? null;

    if (request.explicitApprovalId === true) {
      const existing = this.pendingOtpApprovals.get(request.approvalId);
      if (existing === undefined) {
        throw new BrokerRefusal(
          "approval_not_found",
          `No pending OTP owner selection ${request.approvalId} is active in this broker`,
        );
      }
      if (
        existing.principal.clientId !== request.principal.clientId ||
        existing.principal.agentId !== request.principal.agentId ||
        existing.accountId !== requestAccountId ||
        existing.contextId !== request.contextId ||
        existing.pageId !== request.pageId ||
        existing.docGen !== request.docGen ||
        existing.topOrigin !== request.topOrigin ||
        existing.recipientFrameOrigin !== request.recipientFrameOrigin ||
        existing.frameId !== requestFrameId ||
        existing.frameDocGen !== requestFrameDocGen ||
        existing.challengeStart !== request.challengeStart ||
        existing.recipientFieldKey !== request.recipientFieldKey
      ) {
        throw new BrokerRefusal(
          "binding_mismatch",
          `OTP owner selection ${request.approvalId} does not match the live challenge binding`,
        );
      }
      if (existing.status === "pending") {
        return {
          approved: false,
          pending: true,
          approvalId: existing.approvalId,
          message: `Awaiting authenticated owner OTP selection for ${existing.approvalId}`,
        };
      }
      this.pendingOtpApprovals.delete(existing.approvalId);
      if (existing.status === "denied") {
        return {
          approved: false,
          code: "approval_denied",
          message: existing.denyReason ?? "Owner denied OTP candidate selection",
        };
      }
      return {
        approved: true,
        approvalId: existing.approvalId,
        ...(existing.selectedMessageId !== undefined
          ? { selectedMessageId: existing.selectedMessageId }
          : {}),
      };
    }

    const helper = this.resolveMacOsMessagesOtpHelper();
    if (helper === null) {
      if (!isMacOsMessagesOtpEnvEnabled()) {
        throw new MacOsMessagesOtpError(
          "otp_opt_in_required",
          "macOS Messages OTP reading is disabled by default. Opt in explicitly via TRUSTY_SQUIRE_MACOS_MESSAGES_OTP=1 (or broker config) before requesting owner OTP selection.",
        );
      }
      throw new BrokerRefusal(
        "vault_otp_not_supported",
        "macOS Messages OTP helper is not available on this broker",
      );
    }

    const candidates = await helper.listSanitizedCandidates({
      accountId: requestAccountId,
      origin: request.topOrigin,
      challengeStart: request.challengeStart,
      ...(typeof request.detail?.service === "string" && request.detail.service.trim().length > 0
        ? { service: request.detail.service.trim() }
        : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
    if (candidates.length === 0) {
      throw new MacOsMessagesOtpError(
        "no_new_code",
        `No fresh unconsumed verification code candidates available since ${new Date(request.challengeStart).toISOString()} for owner selection`,
      );
    }

    const pending: PendingOtpOwnerApproval = {
      approvalId: request.approvalId,
      principal: { ...request.principal },
      accountId: requestAccountId,
      contextId: request.contextId,
      pageId: request.pageId,
      docGen: request.docGen,
      topOrigin: request.topOrigin,
      recipientFrameOrigin: request.recipientFrameOrigin,
      frameId: requestFrameId,
      frameDocGen: requestFrameDocGen,
      challengeStart: request.challengeStart,
      recipientFieldKey: request.recipientFieldKey,
      candidates,
      status: "pending",
      createdAtMs: nowMs,
    };
    this.pendingOtpApprovals.set(pending.approvalId, pending);

    const notifyUser = brokerNotifier();
    await notifyUser
      ?.(
        `Owner OTP selection required (${pending.approvalId}) for ${pending.topOrigin}. Run \`mcp otp pending\` to inspect candidates and \`mcp otp approve ${pending.approvalId} <messageId>\` (or \`mcp otp deny ${pending.approvalId}\`) to decide.`,
        {
          code: "otp_owner_selection_required",
          approvalId: pending.approvalId,
          topOrigin: pending.topOrigin,
          recipientFrameOrigin: pending.recipientFrameOrigin,
          challengeStart: pending.challengeStart,
          candidates,
        },
      )
      .catch(() => undefined);

    return {
      approved: false,
      pending: true,
      approvalId: pending.approvalId,
      message: `Awaiting authenticated owner OTP selection for ${pending.approvalId}`,
    };
  }

  /**
   * Authenticated owner read of pending OTP candidate selections. Requires the
   * broker's mode-0600 `ownerToken`; never returns plaintext OTP digits.
   */
  listPendingOtpApprovals(params: Record<string, unknown>): {
    pending: Array<{
      approvalId: string;
      topOrigin: string;
      recipientFrameOrigin: string;
      challengeStart: number;
      recipientFieldKey: string;
      candidates: readonly AmbiguousOtpCandidate[];
      status: "pending" | "approved" | "denied";
      createdAtMs: number;
    }>;
  } {
    const parsed = otpOwnerPendingSchema.safeParse(params);
    if (!parsed.success) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid otp_owner_pending payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    this.verifyOwnerApprovalToken(parsed.data.ownerToken);
    this.pruneExpiredOtpApprovals(Date.now());
    return {
      pending: Array.from(this.pendingOtpApprovals.values()).map((entry) => ({
        approvalId: entry.approvalId,
        topOrigin: entry.topOrigin,
        recipientFrameOrigin: entry.recipientFrameOrigin,
        challengeStart: entry.challengeStart,
        recipientFieldKey: entry.recipientFieldKey,
        candidates: entry.candidates,
        status: entry.status,
        createdAtMs: entry.createdAtMs,
      })),
    };
  }

  /**
   * Authenticated owner decision for a pending OTP selection (`approve` with a
   * broker-observed `selectedMessageId`, or `deny`). Requires the daemon's
   * mode-0600 `ownerToken` — unreachable from unprivileged REPL JS.
   */
  decideOwnerOtpApproval(params: Record<string, unknown>): {
    approvalId: string;
    status: "approved" | "denied";
    selectedMessageId?: string;
  } {
    const parsed = otpOwnerDecideSchema.safeParse(params);
    if (!parsed.success) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `Invalid otp_owner_decide payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    this.verifyOwnerApprovalToken(parsed.data.ownerToken);
    this.pruneExpiredOtpApprovals(Date.now());
    const entry = this.pendingOtpApprovals.get(parsed.data.approvalId);
    if (entry === undefined) {
      throw new BrokerRefusal(
        "approval_not_found",
        `No pending OTP owner selection ${parsed.data.approvalId} found`,
      );
    }
    if (entry.status !== "pending") {
      throw new BrokerRefusal(
        "approval_already_decided",
        `OTP owner selection ${entry.approvalId} is already ${entry.status}`,
      );
    }
    if (parsed.data.decision === "deny") {
      entry.status = "denied";
      if (parsed.data.reason !== undefined) {
        entry.denyReason = parsed.data.reason;
      }
      return { approvalId: entry.approvalId, status: "denied" };
    }
    const selectedId = parsed.data.selectedMessageId?.trim();
    if (selectedId === undefined || selectedId.length === 0) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "Approving an OTP owner selection requires selectedMessageId",
      );
    }
    if (!entry.candidates.some((c) => c.messageId === selectedId)) {
      throw new BrokerRefusal(
        "invalid_arguments",
        `selectedMessageId ${selectedId} is not among the broker-observed candidates for ${entry.approvalId}`,
      );
    }
    entry.status = "approved";
    entry.selectedMessageId = selectedId;
    return {
      approvalId: entry.approvalId,
      status: "approved",
      selectedMessageId: selectedId,
    };
  }

  private resolveDefaultOtpLedgerPath(allowConfigHomeFallback: boolean): string | undefined {
    if (this.config.otpLedgerPath !== undefined && this.config.otpLedgerPath.trim().length > 0) {
      return this.config.otpLedgerPath.trim();
    }
    if (
      this.config.ceremonyJournalPath !== undefined &&
      this.config.ceremonyJournalPath !== ":memory:" &&
      this.config.ceremonyJournalPath.trim().length > 0
    ) {
      return join(dirname(this.config.ceremonyJournalPath), "otp-ledger.wal.sqlite");
    }
    if (!allowConfigHomeFallback) {
      return undefined;
    }
    const configHome =
      process.env.XDG_CONFIG_HOME !== undefined && process.env.XDG_CONFIG_HOME.trim().length > 0
        ? process.env.XDG_CONFIG_HOME.trim()
        : join(homedir(), ".config");
    return join(configHome, "trusty-squire", "otp-ledger.wal.sqlite");
  }

  private resolveMacOsMessagesOtpHelper(): MacOsMessagesOtpHelper | null {
    if (this.configuredOtpHelper !== undefined) {
      return this.configuredOtpHelper;
    }
    if (!isMacOsMessagesOtpEnvEnabled()) {
      return null;
    }
    const explicitEnvDbPath = process.env[MACOS_MESSAGES_OTP_DB_PATH_ENV]?.trim();
    if (process.platform !== "darwin" && (!explicitEnvDbPath || explicitEnvDbPath.length === 0)) {
      return null;
    }
    const resolvedPath =
      explicitEnvDbPath !== undefined && explicitEnvDbPath.length > 0
        ? explicitEnvDbPath
        : defaultMacOsMessagesDbPath();
    const envBoundAccount = process.env[MACOS_MESSAGES_OTP_ACCOUNT_ID_ENV]?.trim();
    // NEVER fall back to `servingAccountId()`: caller RPCs update the serving
    // account, so adopting it here would let an unauthenticated/calling account
    // satisfy its own inbox binding check on an unbound broker.
    const boundAccountId =
      (envBoundAccount && envBoundAccount.length > 0 ? envBoundAccount : undefined) ??
      (this.config.boundAccountId?.trim() || undefined);
    const rawAccountIds = process.env[MACOS_MESSAGES_OTP_ACCOUNT_IDENTIFIERS_ENV]?.trim();
    const boundAccountIdentifiers =
      rawAccountIds !== undefined && rawAccountIds.length > 0
        ? rawAccountIds
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
        : undefined;
    const trustedSenderOrigins = parseTrustedSenderOriginsEnv(
      process.env[MACOS_MESSAGES_OTP_TRUSTED_SENDERS_ENV],
    );
    const cacheKey = JSON.stringify([
      resolvedPath,
      boundAccountId ?? null,
      boundAccountIdentifiers ?? null,
      trustedSenderOrigins ?? null,
    ]);
    if (this.envOtpHelper === undefined || this.envOtpHelper.cacheKey !== cacheKey) {
      this.envOtpHelper?.helper.close();
      const ledgerPath = this.resolveDefaultOtpLedgerPath(true);
      this.envOtpHelper = {
        cacheKey,
        helper: new MacOsMessagesOtpHelper({
          enabled: true,
          dbPath: resolvedPath,
          ...(boundAccountId !== undefined ? { boundAccountId } : {}),
          ...(boundAccountIdentifiers !== undefined ? { boundAccountIdentifiers } : {}),
          ...(trustedSenderOrigins !== undefined ? { trustedSenderOrigins } : {}),
          ...(ledgerPath !== undefined ? { ledgerPath } : {}),
        }),
      };
    }
    return this.envOtpHelper.helper;
  }

  /** Active REPL driver backend selection (`"patchright"` or `"squirewright"`). */
  get driverBackend(): DriverBackendKind {
    return resolveDriverBackendKind(this.config.driverBackend);
  }

  /** Advertise additive broker capability flags in `ConnectResult`. */
  connected(): Record<string, unknown> {
    return { capabilities: BROKER_CAPABILITIES };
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
      liveShare?: ReplLiveShareProvider;
      onPinSession?: (kind: "ceremony" | "share", pinId?: string) => () => void;
      onTouchSession?: () => void;
      defaultEphemeralIdleTtlMs?: number;
      accountId?: string | null;
      targetId?: string;
      cleanup?: () => void;
    },
  ): Promise<string> {
    let sessionAccountId: string | null = options.accountId ?? null;
    let sessionApi: ApiClient | null = null;
    const defaultVault =
      options.vault === undefined
        ? createBrokerApiVaultProvider(() => sessionApi, {
            resolveMacOsMessagesOtpHelper: () => this.resolveMacOsMessagesOtpHelper(),
            otpApprovalHandler:
              this.config.otpApprovalHandler ??
              ((req) => this.handleBuiltInOtpApproval(req)),
            ...(this.config.cardReleaseOverrides !== undefined
              ? { cardReleaseOverrides: this.config.cardReleaseOverrides }
              : {}),
          })
        : null;
    const sessionId = await this.authority.open(principal, async () => ({
      targetId: options.targetId ?? "repl-opaque-target",
      invoke: async (name) => (name === "operate_finish" ? { closed: true } : { ok: true }),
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
      ...(options.liveShare !== undefined ? { liveShare: options.liveShare } : {}),
      ...(options.onPinSession !== undefined ? { onPinSession: options.onPinSession } : {}),
      ...(options.onTouchSession !== undefined ? { onTouchSession: options.onTouchSession } : {}),
      ...(options.defaultEphemeralIdleTtlMs !== undefined
        ? { defaultEphemeralIdleTtlMs: options.defaultEphemeralIdleTtlMs }
        : {}),
      getAccountId: () => sessionAccountId,
      ...(this.authority.ceremonyJournal !== undefined
        ? { journal: this.authority.ceremonyJournal }
        : {}),
    });
    this.replBridges.set(sessionId, {
      principal: { ...principal },
      bridge,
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

  /**
   * The API client for one call's named account, cached per connection so a
   * session reuses one client while its account and token are unchanged. A
   * re-enrollment changes the token, which yields a fresh client rather than
   * replaying a revoked one.
   */
  private apiFor(principal: BrokerPrincipal, account: BrokerAccount | undefined): ApiClient | null {
    if (account === undefined) return null;
    const key = JSON.stringify([account.accountId, account.agentSessionToken, account.apiBaseUrl]);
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
      });
      owned.set(key, api);
    }
    return api;
  }
  /** Transport dispatch for the four Contract B operations. Connection-close
   * (a session-less `close`) is the daemon's connect-scoped concern and never
   * reaches here. */
  async call(
    principal: BrokerPrincipal,
    method: string,
    params: Record<string, unknown>,
    requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    const dispatch = async (signal?: AbortSignal): Promise<unknown> => {
      if (method === "open") return await this.open(principal, params, requestId, signal);
      if (method === "command") return await this.command(principal, params, requestId, signal);
      if (method === "close") return await this.closeSession(principal, params, requestId);
      if (method === "rpc") return await this.rpc(principal, params, requestId, signal);
      if (method === "handoff") return await this.handoffSession(principal, params);
      if (method === "resume") return await this.resumeSession(principal, params);
      if (method === "otp_owner_pending") return this.listPendingOtpApprovals(params);
      if (method === "otp_owner_decide") return this.decideOwnerOtpApproval(params);
      throw new BrokerRefusal("unknown_method", "Unknown broker method");
    };
    if (
      requestSignal === undefined &&
      (method === "open" || method === "command" || method === "rpc")
    ) {
      return await this.withRegisteredRequest(principal, requestId, (signal) => dispatch(signal));
    }
    return await dispatch(requestSignal);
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
      const defaultVault = createBrokerApiVaultProvider(() => api, {
        resolveMacOsMessagesOtpHelper: () => this.resolveMacOsMessagesOtpHelper(),
        otpApprovalHandler:
          this.config.otpApprovalHandler ?? ((req) => this.handleBuiltInOtpApproval(req)),
        ...(this.config.cardReleaseOverrides !== undefined
          ? { cardReleaseOverrides: this.config.cardReleaseOverrides }
          : {}),
      });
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

  /** Abort exactly one registered request. The connection, its lease and its
   * other sessions are untouched. */
  cancel(principal: BrokerPrincipal, requestId: string): boolean {
    const active = this.requestControllers.get(JSON.stringify([principal.clientId, requestId]));
    if (active === undefined) return false;
    active.controller.abort(new BrokerRefusal("cancelled", "Caller cancelled the request"));
    return true;
  }

  /** TransportPort abort hook forwarding wire `abort` frames directly to `cancel`. */
  abort(principal: BrokerPrincipal, requestId: string): boolean {
    return this.cancel(principal, requestId);
  }

  /** Resolve normalized durable profile path (or undefined for ephemeral opens). */
  private resolveDurableProfileDir(input: {
    profile?: string | undefined;
    ephemeral?: boolean | undefined;
  }): string | undefined {
    if (input.ephemeral === true) return undefined;
    if (input.profile !== undefined) {
      return resolveNamedProfileDir(
        input.profile,
        this.config.profilesRootDir !== undefined
          ? { profilesRootDir: this.config.profilesRootDir }
          : undefined,
      );
    }
    return this.config.defaultProfileDir ?? currentProfileDir();
  }

  private hasActiveSquirewrightCell(profileKey: string): boolean {
    const existing = this.squirewrightCells.get(profileKey);
    if (existing === undefined) return false;
    if (existing.driver?.client.isClosed === true) {
      this.squirewrightCells.delete(profileKey);
      return false;
    }
    return true;
  }

  private hasActiveLegacyProfile(profileKey: string): boolean {
    if ((this.legacyActiveProfiles.get(profileKey)?.count ?? 0) > 0) return true;
    return brokerBrowserCustody()?.hasActiveProfile?.(profileKey) === true;
  }

  private resolveLiveLegacyCdpEndpoint(profileKey: string): string | undefined {
    const entry = this.legacyActiveProfiles.get(profileKey);
    if (entry !== undefined) {
      for (const ep of entry.endpoints.values()) {
        if (ep.length > 0) return ep;
      }
    }
    return undefined;
  }

  private claimLegacyProfile(profileKey: string): {
    release: () => void;
    setCdpEndpoint: (endpoint: string | null) => void;
  } {
    const token = Symbol("legacy-profile-claim");
    const existing = this.legacyActiveProfiles.get(profileKey);
    const entry = existing ?? { count: 0, endpoints: new Map<symbol, string>() };
    entry.count += 1;
    this.legacyActiveProfiles.set(profileKey, entry);
    let released = false;
    return {
      setCdpEndpoint: (endpoint: string | null) => {
        if (released) return;
        if (endpoint !== null && endpoint.length > 0) entry.endpoints.set(token, endpoint);
        else entry.endpoints.delete(token);
      },
      release: () => {
        if (released) return;
        released = true;
        entry.endpoints.delete(token);
        entry.count = Math.max(0, entry.count - 1);
        if (entry.count === 0) this.legacyActiveProfiles.delete(profileKey);
      },
    };
  }

  /** open: start one operator session on the shared browser. */
  async open(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
    requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<OpenResult> {
    const input = openSchema.parse(params);
    if (input.profile !== undefined && input.ephemeral === true) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "Cannot combine named durable profile with ephemeral: true",
      );
    }
    if (input.profile !== undefined) {
      // Strictly validate slug & path safety BEFORE touching disk or admitting a session.
      resolveNamedProfileDir(
        input.profile,
        this.config.profilesRootDir !== undefined
          ? { profilesRootDir: this.config.profilesRootDir }
          : undefined,
      );
    }
    const selectedBackend = this.driverBackend;
    // Select Squirewright ONLY for explicit REPL opens (`repl: true`). Legacy
    // `operate_start` / `operate_drive` and ceremony opens ALWAYS stay on the
    // legacy Patchright path until Phase 6 cutover.
    if (selectedBackend === "squirewright" && input.repl === true && input.ceremony !== true) {
      return await this.openSquirewrightSession(principal, input, requestSignal);
    }
    const legacyProfileDir = this.resolveDurableProfileDir(input);
    const legacyProfileKey =
      legacyProfileDir !== undefined ? profilePathIdentity(legacyProfileDir) : undefined;
    if (legacyProfileKey !== undefined && this.hasActiveSquirewrightCell(legacyProfileKey)) {
      throw new BrokerRefusal(
        "incompatible_runtime",
        "Profile already has an active Squirewright session running over a private --remote-debugging-pipe (zero TCP port); close it before opening a legacy browser session on the same profile",
      );
    }
    const tool = findTool("operate_start", this.tools);
    if (tool === null || !isOperatorCommand(tool.name))
      throw new BrokerRefusal("unknown_tool", "Tool is not an operator command");
    // A ceremony open is identity-neutral: when the shared browser is
    // already live under some identity, the opener reuses it instead of
    // requesting a bare one — a bare request would be refused
    // incompatible_runtime while other sessions are live, or would recycle
    // the shared Chrome underneath them when none are.
    const args = tool.inputSchema.parse(
      deriveOpenToolArgs(input, brokerBrowserCustody()?.liveProxyUrl?.()),
    ) as Record<string, unknown>;
    if (requestSignal?.aborted) throw requestSignal.reason;
    const account = input.account;
    const pinnedApi = this.apiFor(principal, account);
    // The handler runs tools that resolve the serving account (inbox consent,
    // registry attribution). Publishing the account this call named keeps that
    // resolution at the point of use instead of at daemon startup.
    setServingAccountId(account?.accountId ?? null);
    let observation: unknown;
    let internalId = "";
    let targetId = "no-page";
    let reapedDuringOpen = false;
    if (legacyProfileDir !== undefined && input.account?.accountId !== undefined) {
      await assertProfileAccountBinding(legacyProfileDir, input.account.accountId);
    }
    const legacyClaim =
      legacyProfileKey !== undefined
        ? this.claimLegacyProfile(legacyProfileKey)
        : { release: () => undefined, setCdpEndpoint: () => undefined };
    const releaseLegacyProfile = legacyClaim.release;
    let sessionId: string;
    try {
      sessionId = await this.authority.open(
        principal,
        async (id, signal) => {
          if (signal.aborted) throw new BrokerRefusal("cancelled", "Start cancelled");
          observation = await withOperatorRequestContext(
            signal,
            async () =>
              // The connect re-auth ceremony needs no admission carve-out: starts
              // are deliberately not Google-gated at all.
              await withBrokerAdmission(
                { sessionId: id, ...(account === undefined ? {} : { account }) },
                async () =>
                  await tool.handler(args, pinnedApi, {
                    ...(input.initialObservation === undefined
                      ? {}
                      : { initialObservation: input.initialObservation }),
                    ...(input.profile === undefined ? {} : { profile: input.profile }),
                    ...(input.ephemeral === true
                      ? {
                          ephemeral: true,
                          onEphemeralReaped: async () => {
                            reapedDuringOpen = true;
                            const bridgeEntry = this.replBridges.get(id);
                            if (bridgeEntry !== undefined) {
                              bridgeEntry.bridge.close("ephemeral_idle_reaped");
                              bridgeEntry.cleanup?.();
                              this.replBridges.delete(id);
                            }
                            await this.authority.expireSession(id);
                          },
                        }
                      : {}),
                    ...(input.ephemeralIdleTtlMs === undefined
                      ? {}
                      : { ephemeralIdleTtlMs: input.ephemeralIdleTtlMs }),
                    ...(input.background === undefined ? {} : { background: input.background }),
                  }),
              ),
          );
          if (signal.aborted) throw signal.reason ?? new Error("operator_request_cancelled");
          internalId = String((observation as { session_id: string }).session_id);
          const session = sessionForCall(internalId);
          if (session === undefined) {
            await finishProvisionSession(internalId);
            releaseLegacyProfile();
            return {
              targetId: "no-page",
              invoke: async () => {
                throw new BrokerRefusal("auth_required", "Connect before starting");
              },
              close: async () => {
                releaseLegacyProfile();
                return true;
              },
              orphan: async () => {
                releaseLegacyProfile();
              },
            };
          }
        targetId = await session.browser.brokerTargetId();
        legacyClaim.setCdpEndpoint(session.browser.cdpEndpoint ?? null);
        const unbindGate =
          typeof session.browser.bindCeremonyGate === "function"
            ? session.browser.bindCeremonyGate(this.authority.ceremonyGate)
            : undefined;
        const opaqueBackend = createOpaqueBrowserDriver(session.browser);
        let sessionApi: ApiClient | null = pinnedApi;
        let sessionAccountId: string | null = account?.accountId ?? null;
        const defaultVault = createBrokerApiVaultProvider(() => sessionApi, {
          getCurrentUrl: () => session.browser.currentUrl(),
          resolveMacOsMessagesOtpHelper: () => this.resolveMacOsMessagesOtpHelper(),
          otpApprovalHandler:
            this.config.otpApprovalHandler ?? ((req) => this.handleBuiltInOtpApproval(req)),
          ...(this.config.cardReleaseOverrides !== undefined
            ? { cardReleaseOverrides: this.config.cardReleaseOverrides }
            : {}),
        });
        const vaultProvider =
          this.config.replVaultProviderFactory?.({
            principal,
            sessionId: id,
            api: pinnedApi,
          }) ?? defaultVault;
        const liveShareProvider: ReplLiveShareProvider = {
          startShare: async ({ handle, foreground, signal: shareSignal, onEnded }) => {
            const targetPage = session.browser.resolvePageArg(handle) ?? undefined;
            const fg =
              foreground === true
                ? await session.browser.bringToForeground(targetPage)
                : undefined;
            const details = await shareOperateSession(
              session,
              this.config.shareTunnelFactory,
              targetPage,
              {
                ...(shareSignal !== undefined ? { signal: shareSignal } : {}),
                ...(onEnded !== undefined ? { onEnded } : {}),
              },
            );
            return {
              url: details.url,
              expiresAt: details.expires_at,
              control: details.control,
              ...(fg !== undefined ? { foreground: fg } : {}),
            };
          },
          stopShare: async () => {
            await stopOperateShareAndWait(session);
            return { stopped: true };
          },
          isShareLive: () => hasActiveOperateShare(session),
        };
        const replBridge = new ReplBrokerBridge({
          authority: this.authority,
          sessionId: id,
          principal,
          driver: opaqueBackend,
          vault: vaultProvider,
          liveShare: liveShareProvider,
          withAgentAction: (action, actionSignal) =>
            withAgentShareControl(session, action, actionSignal),
          onPinSession: (kind, pinId) =>
            brokerBrowserCustody()?.pinSession?.(session.browser, kind, pinId) ?? (() => undefined),
          onTouchSession: () => {
            brokerBrowserCustody()?.touchSession?.(session.browser);
          },
          ...(input.ephemeralIdleTtlMs !== undefined
            ? { defaultEphemeralIdleTtlMs: input.ephemeralIdleTtlMs }
            : {}),
          getAccountId: () => sessionAccountId,
          ...(this.authority.ceremonyJournal !== undefined
            ? { journal: this.authority.ceremonyJournal }
            : {}),
        });
        this.replBridges.set(id, {
          principal: { ...principal },
          bridge: replBridge,
          getAccountId: () => sessionAccountId,
          setAccountId: (nextAccountId) => {
            sessionAccountId = nextAccountId;
          },
          getTopOrigin: async () => safeOriginFromUrl(session.browser.currentUrl()),
          setApi: (nextApi) => {
            sessionApi = nextApi;
          },
          cleanup: () => {
            stopOperateShare(session);
            defaultVault.cleanup();
            unbindGate?.();
            releaseLegacyProfile();
          },
        });
        return {
          targetId,
          deliverCredentials: input.deliverCredentials === true,
          prepare: async (name, commandArgs) => {
            const ref = commandArgs.ref;
            return name === "operate_login" &&
              typeof commandArgs.provider === "string" &&
              typeof ref === "string"
              ? await withProvisionSessionCall(internalId, async () =>
                  preparePublicOAuthLoginTarget(internalId, ref),
                )
              : undefined;
          },
          invoke: async (
            name,
            commandArgs,
            signal,
            commandId,
            prepared,
            callAccount,
            caller,
            deliverCredentials,
          ) => {
            if (!session.browser.isConnected())
              throw new BrokerRefusal(
                "browser_lost",
                "Browser transport lost; do not replay mutations",
              );
            const command = findTool(name, this.tools);
            if (command === null)
              throw new BrokerRefusal("unknown_tool", "Unknown operator command");
            const translated = { ...commandArgs, session_id: internalId };
            const notifyUser = brokerNotifier();
            // The account is resolved per command, from the account THIS call
            // named: a session that outlives a re-enrollment acts as the
            // freshly enrolled account on its next call.
            const commandApi = this.apiFor(caller ?? principal, callAccount);
            const executeHandler = async () =>
              await command.handler(translated, commandApi, {
                signal,
                ...(notifyUser ? { notifyUser } : {}),
                ...(deliverCredentials === true ? { deliverCredentials: true } : {}),
              });
            const execute = async () =>
              prepared === undefined
                ? await executeHandler()
                : await withPreparedOAuthLoginTarget(
                    prepared as PreparedOAuthLoginTarget,
                    executeHandler,
                  );
            let dispatchAttempted = false;
            const executeOwned = async () =>
              await withOperatorRequestContext(
                signal,
                execute,
                async () => {
                  dispatchAttempted = true;
                },
                {
                  operationId: commandId,
                  onTerminalSettled: () => this.authority.retire(principal, id),
                },
              );
            try {
              const result =
                name === "operate_finish"
                  ? await executeOwned()
                  : await withProvisionSessionCall(
                      internalId,
                      async () =>
                        needsAgentBrowserControl(name)
                          ? await withAgentShareControl(session, executeOwned, signal)
                          : await executeOwned(),
                      signal,
                    );
              const mapped = maskSessionOutput(session, remapSession(result, internalId, id));
              if (name === "operate_finish" && closedResult(result)) {
                releaseLegacyProfile();
              }
              return mapped;
            } catch (error) {
              const preDispatch = provenPreDispatchMutationFailure(error);
              if (!dispatchAttempted && preDispatch !== null)
                return new DeliveredPreDispatchFailure(preDispatch.code);
              // The stdio and shared MCP front ends have no browser-owned card
              // mask. Scrub a browser error here, before either transport can
              // return it to a model-facing tool result.
              if (error instanceof Error) {
                const masked = maskSessionOutput<string>(session, error.message);
                if (masked !== error.message)
                  throw new BrokerRefusal(
                    error instanceof BrokerRefusal ? error.code : "broker_execution_failed",
                    masked,
                  );
              }
              throw error;
            }
          },
          close: async (reason) => {
            try {
              const bridgeEntry = this.replBridges.get(id);
              if (bridgeEntry !== undefined) {
                bridgeEntry.bridge.close(`session_close_${reason ?? "finish"}`);
                bridgeEntry.cleanup?.();
                this.replBridges.delete(id);
              }
              if (sessionForCall(internalId) === undefined) {
                await brokerBrowserCustody()?.release(session.browser);
                return true;
              }
              if (reason === "expiry") return await forceFinishProvisionSession(internalId);
              const result = await finishProvisionSession(internalId);
              return result.closed;
            } finally {
              releaseLegacyProfile();
            }
          },
          orphan: async () => {
            try {
              await brokerBrowserCustody()?.orphan(session.browser);
            } finally {
              releaseLegacyProfile();
            }
          },
        };
      },
      async (id) => {
        try {
          const sessionId = internalId === "" ? id : internalId;
          const session = sessionForCall(sessionId);
          if (session !== undefined && !(await finishProvisionSession(sessionId)).closed)
            return false;
          return (await brokerBrowserCustody()?.cleanupAdmission(id)) ?? false;
        } finally {
          releaseLegacyProfile();
        }
      },
      async (id) => {
        try {
          const sessionId = internalId === "" ? id : internalId;
          const session = sessionForCall(sessionId);
          if (session !== undefined) {
            await brokerBrowserCustody()?.orphan(session.browser);
            return;
          }
          await brokerBrowserCustody()?.orphanAdmission(id);
        } finally {
          releaseLegacyProfile();
        }
      },
      requestSignal,
    );
    } catch (err) {
      releaseLegacyProfile();
      throw err;
    }
    if (reapedDuringOpen) {
      await this.authority.expireSession(sessionId);
      throw new BrokerRefusal("stale_lease", "Ephemeral session expired during startup");
    }
    if (targetId === "no-page") {
      await this.authority.close(principal, sessionId);
      return {
        observation: remapSession(observation, internalId, sessionId) as OpenResult["observation"],
      };
    }
    const result = remapSession(observation, internalId, sessionId) as Record<string, unknown>;
    return {
      sessionId,
      observation: {
        ...result,
        broker: { targetId, pid: process.pid },
      } as unknown as OpenResult["observation"],
    };
  }

  private async openSquirewrightSession(
    principal: BrokerPrincipal,
    input: z.infer<typeof openSchema>,
    requestSignal?: AbortSignal,
  ): Promise<OpenResult> {
    if (requestSignal?.aborted) throw requestSignal.reason;
    const account = input.account;
    const pinnedApi = this.apiFor(principal, account);
    setServingAccountId(account?.accountId ?? null);

    const isEphemeral = input.ephemeral === true;
    const profileDir = this.resolveDurableProfileDir(input);
    const profileKey = profileDir !== undefined ? profilePathIdentity(profileDir) : undefined;

    const effectiveCdpEndpoint =
      this.config.cdpEndpoint ??
      (process.env.BOT_CDP_ENDPOINT !== undefined && process.env.BOT_CDP_ENDPOINT.trim().length > 0
        ? process.env.BOT_CDP_ENDPOINT.trim()
        : undefined);

    // Atomic custody admission for durable profiles: validate account binding,
    // proxy compatibility, live endpoint selection, and recycle pinning BEFORE
    // touching Chrome.
    let joinedLegacyAdmission: { cdpEndpoint: string; release: () => void } | null = null;
    if (!isEphemeral && profileDir !== undefined && profileKey !== undefined && effectiveCdpEndpoint === undefined) {
      const custody = brokerBrowserCustody();
      if (typeof custody?.joinProfileForExternalCdp === "function") {
        const joined = await custody.joinProfileForExternalCdp(
          {
            profileDir,
            ...(input.profile !== undefined ? { profile: input.profile } : {}),
            ...(input.proxy !== undefined ? { proxyUrl: input.proxy } : {}),
          },
          account?.accountId,
        );
        if (joined !== null) {
          joinedLegacyAdmission = { cdpEndpoint: joined.cdpEndpoint, release: joined.release };
        }
      }
      if (joinedLegacyAdmission === null) {
        if (account?.accountId !== undefined) {
          await assertProfileAccountBinding(profileDir, account.accountId);
        }
        if (this.hasActiveLegacyProfile(profileKey)) {
          const legacyEp = this.resolveLiveLegacyCdpEndpoint(profileKey);
          if (legacyEp === undefined) {
            throw new BrokerRefusal(
              "incompatible_runtime",
              "Profile already has an active legacy browser session without an attachable CDP endpoint; close it before opening a Squirewright session on the same profile",
            );
          }
          const liveLegacyProxy = custody?.liveProxyUrl?.(profileKey);
          if (
            input.proxy !== undefined &&
            canonicalProxyKey(input.proxy) !== canonicalProxyKey(liveLegacyProxy ?? null)
          ) {
            throw new BrokerRefusal(
              "incompatible_runtime",
              "Profile already has an active legacy browser session with a different proxy configuration",
            );
          }
          joinedLegacyAdmission = { cdpEndpoint: legacyEp, release: () => undefined };
        }
      }
    }

    let currentUrl = input.serviceUrl;
    let targetId =
      effectiveCdpEndpoint !== undefined || joinedLegacyAdmission !== null
        ? "squirewright-remote-cdp"
        : "squirewright-cdp";
    let captchaOwnerAction:
      | {
          status: "needs_owner_action";
          reason: "captcha_challenge_wall" | "captcha_unsolved";
          kind: string;
          attempts: number;
          frameUrl: string;
        }
      | undefined;

    const releaseLegacyPin: () => void = joinedLegacyAdmission?.release ?? (() => undefined);
    let sessionId: string;
    try {
      sessionId = await this.authority.open(
      principal,
      async (id, signal) => {
        if (signal.aborted) throw new BrokerRefusal("cancelled", "Start cancelled");
        // Preserve omitted `background` mode on cell reuse (matching Milestone 2
        // `runtime.ts:660-665`): an omitted mode adopts the active cell's mode,
        // while an explicit conflicting mode is refused with `incompatible_runtime`.
        const requestedBackground = input.background;
        const requestedProxyKey =
          input.proxy !== undefined ? canonicalProxyKey(input.proxy) : null;
        const legacyCdpAttach = joinedLegacyAdmission?.cdpEndpoint;
        const joinedLegacyChrome = legacyCdpAttach !== undefined;
        const useSharedCell =
          !isEphemeral &&
          !joinedLegacyChrome &&
          profileDir !== undefined &&
          profileKey !== undefined &&
          this.config.squirewrightDriverFactory === undefined &&
          effectiveCdpEndpoint === undefined;

        let driver: SquirewrightDriver;
        let activeCell:
          | {
              launchPromise: Promise<SquirewrightDriver>;
              driver: SquirewrightDriver | null;
              refCount: number;
              background: boolean;
              proxyKey: string | null;
              initialPageClaimed: boolean;
            }
          | undefined;
        let sessionView: SquirewrightSessionView | null = null;
        let released = false;

        const awaitWithAbort = async <T>(promise: Promise<T>): Promise<T> => {
          if (signal.aborted) {
            throw new BrokerRefusal("cancelled", "Start cancelled");
          }
          return await new Promise<T>((resolve, reject) => {
            const onAbort = (): void => {
              reject(new BrokerRefusal("cancelled", "Start cancelled"));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            promise.then(
              (val) => {
                signal.removeEventListener("abort", onAbort);
                resolve(val);
              },
              (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          });
        };

        if (joinedLegacyChrome) {
          driver = await SquirewrightDriver.connect({
            cdpEndpoint: legacyCdpAttach!,
            attachOnlyOwned: true,
            ...(this.config.squirewrightCaptchaOptions !== undefined
              ? { captchaOptions: this.config.squirewrightCaptchaOptions }
              : {}),
            signal,
          });
        } else if (useSharedCell) {
          const existingCell = this.squirewrightCells.get(profileKey);
          if (existingCell !== undefined && existingCell.driver?.client.isClosed === true) {
            this.squirewrightCells.delete(profileKey);
          }
          const liveCell = this.squirewrightCells.get(profileKey);
          if (liveCell !== undefined) {
            if (requestedBackground !== undefined && liveCell.background !== requestedBackground) {
              throw new BrokerRefusal(
                "incompatible_runtime",
                `Profile already has an active ${liveCell.background ? "background" : "headed"} Squirewright session; close it before opening a ${requestedBackground ? "background" : "headed"} session`,
              );
            }
            if (requestedProxyKey !== null && requestedProxyKey !== liveCell.proxyKey) {
              throw new BrokerRefusal(
                "incompatible_runtime",
                "Profile already has an active Squirewright session with a different proxy configuration",
              );
            }
            liveCell.refCount += 1;
            activeCell = liveCell;
          } else {
            const launchBackground = requestedBackground ?? true;
            const effectiveProxyKey =
              requestedProxyKey ?? canonicalProxyKey(peekStickyProxyForProfile(profileDir));
            const custodyForLaunch = brokerBrowserCustody();
            const launchPromise = SquirewrightDriver.launch({
              background: launchBackground,
              ...(this.config.squirewrightHeadless !== undefined
                ? { headless: this.config.squirewrightHeadless }
                : {}),
              profileDir,
              ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
              ...(this.config.squirewrightProbeEgressGeo !== undefined
                ? { probeEgressGeo: this.config.squirewrightProbeEgressGeo }
                : {}),
              ...(custodyForLaunch?.withProfileOperationLease !== undefined
                ? {
                    withProfileLease: <T>(dir: string, fn: () => T): T =>
                      custodyForLaunch.withProfileOperationLease!(dir, fn),
                  }
                : {}),
              ...(this.config.squirewrightCaptchaOptions !== undefined
                ? { captchaOptions: this.config.squirewrightCaptchaOptions }
                : {}),
            });
            const createdCell: {
              launchPromise: Promise<SquirewrightDriver>;
              driver: SquirewrightDriver | null;
              refCount: number;
              background: boolean;
              proxyKey: string | null;
              initialPageClaimed: boolean;
            } = {
              launchPromise,
              driver: null,
              refCount: 1,
              background: launchBackground,
              proxyKey: effectiveProxyKey,
              initialPageClaimed: false,
            };
            // Publish single-flight entry synchronously before awaiting launch
            // so concurrent first opens on the same durable profile share one Chrome cell.
            this.squirewrightCells.set(profileKey, createdCell);
            void launchPromise.then(
              (launched) => {
                createdCell.driver = launched;
                createdCell.proxyKey = launched.effectiveProxyUrl;
              },
              () => {
                if (this.squirewrightCells.get(profileKey) === createdCell) {
                  this.squirewrightCells.delete(profileKey);
                }
              },
            );
            activeCell = createdCell;
          }

          try {
            driver = await awaitWithAbort(activeCell.launchPromise);
            activeCell.driver = driver;
            activeCell.proxyKey = driver.effectiveProxyUrl;
          } catch (err) {
            activeCell.refCount = Math.max(0, activeCell.refCount - 1);
            if (activeCell.refCount === 0) {
              if (this.squirewrightCells.get(profileKey) === activeCell) {
                this.squirewrightCells.delete(profileKey);
              }
              void activeCell.launchPromise.then(
                (launched) => launched.close().catch(() => undefined),
                () => undefined,
              );
            }
            throw err;
          }
        } else {
          driver =
            this.config.squirewrightDriverFactory !== undefined
              ? await this.config.squirewrightDriverFactory({
                  principal,
                  sessionId: id,
                  serviceUrl: input.serviceUrl,
                  ...(profileDir !== undefined ? { profileDir } : {}),
                  ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
                  ...(input.background !== undefined ? { background: input.background } : {}),
                  ...(isEphemeral ? { ephemeral: true } : {}),
                  ...(effectiveCdpEndpoint !== undefined
                    ? { cdpEndpoint: effectiveCdpEndpoint }
                    : {}),
                })
              : effectiveCdpEndpoint !== undefined
                ? await SquirewrightDriver.connect({
                    cdpEndpoint: effectiveCdpEndpoint,
                    ...(this.config.squirewrightCaptchaOptions !== undefined
                      ? { captchaOptions: this.config.squirewrightCaptchaOptions }
                      : {}),
                    signal,
                  })
                : await (() => {
                    const custodyForLaunch = brokerBrowserCustody();
                    return SquirewrightDriver.launch({
                      background: requestedBackground ?? true,
                      ...(this.config.squirewrightHeadless !== undefined
                        ? { headless: this.config.squirewrightHeadless }
                        : {}),
                      ...(profileDir !== undefined ? { profileDir } : {}),
                      ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
                      ...(this.config.squirewrightProbeEgressGeo !== undefined
                        ? { probeEgressGeo: this.config.squirewrightProbeEgressGeo }
                        : {}),
                      ...(custodyForLaunch?.withProfileOperationLease !== undefined
                        ? {
                            withProfileLease: <T>(dir: string, fn: () => T): T =>
                              custodyForLaunch.withProfileOperationLease!(dir, fn),
                          }
                        : {}),
                      ...(this.config.squirewrightCaptchaOptions !== undefined
                        ? { captchaOptions: this.config.squirewrightCaptchaOptions }
                        : {}),
                      signal,
                    });
                  })();
        }

        const releaseDriver = async (): Promise<void> => {
          if (released) return;
          released = true;
          try {
            if (joinedLegacyChrome) {
              if (sessionView !== null) {
                await sessionView.closeOwnedPages().catch(() => undefined);
              }
              await driver.close().catch(() => undefined);
              return;
            }
            if (useSharedCell && profileKey !== undefined && activeCell !== undefined) {
              const cell = this.squirewrightCells.get(profileKey);
              if (cell === activeCell) {
                cell.refCount = Math.max(0, cell.refCount - 1);
                if (cell.refCount > 0) {
                  if (sessionView !== null) {
                    await sessionView.closeOwnedPages().catch(() => undefined);
                  }
                  return;
                }
                this.squirewrightCells.delete(profileKey);
              }
            }
            await driver.close().catch(() => undefined);
          } finally {
            releaseLegacyPin();
          }
        };

        targetId =
          driver.transportKind === "websocket" ? "squirewright-remote-cdp" : "squirewright-cdp";

        try {
          let landed: OpaquePageInfo;
          const claimInitialPage =
            joinedLegacyChrome ? false : activeCell === undefined ? true : !activeCell.initialPageClaimed;
          if (activeCell !== undefined && claimInitialPage) {
            activeCell.initialPageClaimed = true;
          }
          if (!claimInitialPage) {
            landed = await withOperatorRequestContext(signal, () =>
              driver.newPage({
                ...(input.serviceUrl.length > 0 ? { url: input.serviceUrl } : {}),
              }),
            );
          } else {
            const initialPage = (await driver.listPages())[0] ?? (await driver.currentPage());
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
          sessionView = new SquirewrightSessionView(driver, landed.handle.pageId);
          currentUrl = landed.url;
          const captcha = await sessionView.attemptLocalCaptcha(landed.handle);
          if (captcha.status === "needs_owner_action") {
            captchaOwnerAction = captcha;
          }
        } catch (err) {
          await releaseDriver();
          throw err;
        }

        const liveShareProvider = createSquirewrightLiveShareProvider(
          driver,
          this.config.shareTunnelFactory,
        );
        const unbindGate = driver.bindCeremonyGate(this.authority.ceremonyGate);
        let sessionApi: ApiClient | null = pinnedApi;
        let sessionAccountId: string | null = account?.accountId ?? null;
        const defaultVault = createBrokerApiVaultProvider(() => sessionApi, {
          getCurrentUrl: () => currentUrl,
          ...(this.config.cardReleaseOverrides !== undefined
            ? { cardReleaseOverrides: this.config.cardReleaseOverrides }
            : {}),
        });
        const vaultProvider =
          this.config.replVaultProviderFactory?.({
            principal,
            sessionId: id,
            api: pinnedApi,
          }) ?? defaultVault;

        // Ephemeral session idle reaping (matching legacy BrowserCustody TTL + pin semantics).
        const idleTtlMs = input.ephemeralIdleTtlMs ?? DEFAULT_EPHEMERAL_IDLE_TTL_MS;
        const activePins = new Set<string>();
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        let cleanedUp = false;

        const clearIdleTimer = (): void => {
          if (idleTimer !== null) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
        };

        const cleanup = (): void => {
          if (cleanedUp) return;
          cleanedUp = true;
          clearIdleTimer();
          activePins.clear();
          unbindGate();
          defaultVault.cleanup();
          void liveShareProvider.stopShare().catch(() => undefined);
          void releaseDriver();
        };

        const armIdleTimer = (): void => {
          if (!isEphemeral || cleanedUp) return;
          clearIdleTimer();
          if (activePins.size > 0) return;
          idleTimer = setTimeout(() => {
            idleTimer = null;
            if (cleanedUp || activePins.size > 0) return;
            const entry = this.replBridges.get(id);
            if (entry !== undefined) {
              entry.bridge.close("ephemeral_idle_reaped");
              this.replBridges.delete(id);
            }
            cleanup();
            void this.authority.expireSession(id).catch(() => undefined);
          }, idleTtlMs);
          idleTimer.unref();
        };

        const replBridge = new ReplBrokerBridge({
          authority: this.authority,
          sessionId: id,
          principal,
          driver: sessionView,
          vault: vaultProvider,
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
          ...(this.authority.ceremonyJournal !== undefined
            ? { journal: this.authority.ceremonyJournal }
            : {}),
        });

        this.replBridges.set(id, {
          principal: { ...principal },
          bridge: replBridge,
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
          cleanup,
        });

        armIdleTimer();

        return {
          targetId,
          deliverCredentials: input.deliverCredentials === true,
          invoke: async (name) => {
            if (name === "operate_finish") return { closed: true };
            throw new BrokerRefusal(
              "unsupported_legacy_command",
              `Legacy command "${name}" is not supported on a Squirewright REPL session; use REPL rpc methods`,
            );
          },
          close: async (reason) => {
            const bridgeEntry = this.replBridges.get(id);
            if (bridgeEntry !== undefined) {
              bridgeEntry.bridge.close(`session_close_${reason ?? "finish"}`);
              this.replBridges.delete(id);
            }
            if (!cleanedUp) {
              cleanedUp = true;
              clearIdleTimer();
              activePins.clear();
              unbindGate();
              defaultVault.cleanup();
              await liveShareProvider.stopShare().catch(() => undefined);
              await releaseDriver();
            }
            return true;
          },
          orphan: async () => undefined,
        };
      },
      async () => true,
      async () => undefined,
      requestSignal,
    );
    } catch (err) {
      releaseLegacyPin();
      throw err;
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
              },
              needs_user: {
                wall: captchaOwnerAction.reason,
                reason: captchaOwnerAction.reason,
                kind: captchaOwnerAction.kind,
                frame_url: captchaOwnerAction.frameUrl,
              },
            }
          : {}),
        broker: { targetId, pid: process.pid },
      } as unknown as OpenResult["observation"],
    };
  }

  /** command: one operator verb against an owned session. */
  async command(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
    requestId: string,
    requestSignal?: AbortSignal,
  ): Promise<CommandResult> {
    const input = commandSchema.parse(params);
    const receivedAtMs = Date.now();
    const received = performance.now();
    audit(input.sessionId, "command_received", {
      operation_id: requestId,
      received_at_ms: receivedAtMs,
    });
    try {
      const tool = findTool(input.name, this.tools);
      if (tool === null || !isOperatorCommand(tool.name))
        throw new BrokerRefusal("unknown_tool", "Tool is not an operator command");
      if (tool.name === "operate_start")
        throw new BrokerRefusal("unknown_tool", "Start is the open operation");
      if (tool.name === "operate_finish")
        throw new BrokerRefusal("unknown_tool", "Finish is the close operation");
      const args = tool.inputSchema.parse(input.args) as Record<string, unknown>;
      if (args.session_id !== input.sessionId)
        throw new BrokerRefusal("stale_lease", "An owned session is required");
      if (tool.name === "inject_card" && this.authority.ceremonyJournal !== undefined) {
        this.authority.assertOwnedSession(principal, input.sessionId);
        const journal = this.authority.ceremonyJournal;
        const bridgeEntry = this.replBridges.get(input.sessionId);
        const callerAccountId = input.account?.accountId ?? bridgeEntry?.getAccountId() ?? null;
        const requestedApprovalId =
          typeof args.approval_id === "string" ? args.approval_id : undefined;

        // Scope WAL downgrade protection strictly to the same payment approval so
        // unrelated orders on the same site are never blocked.
        const exactRecord =
          requestedApprovalId !== undefined ? journal.getApproval(requestedApprovalId) : null;
        if (exactRecord !== null && exactRecord.kind === "payment" && exactRecord.status !== "pending") {
          if (exactRecord.accountId !== null && exactRecord.accountId !== callerAccountId) {
            throw new BrokerRefusal(
              "unauthorized_principal",
              "Approval does not belong to the calling account",
            );
          }
          const isUnknown =
            exactRecord.status === "outcome_unknown" ||
            exactRecord.status === "consumed" ||
            exactRecord.status === "dispatched";
          if (isUnknown) {
            return {
              result: {
                status: "outcome_unknown",
                code: "outcome_unknown",
                reconciliationRequired: true,
                approval_id: exactRecord.approvalId,
                approvalId: exactRecord.approvalId,
                ...(exactRecord.submitIntentId !== null
                  ? { submitIntentId: exactRecord.submitIntentId }
                  : {}),
                dispatchCount: exactRecord.dispatchCount,
                topOrigin: exactRecord.topOrigin,
                message: `Payment ${exactRecord.approvalId} is ${exactRecord.status} in durable WAL (dispatchCount=${exactRecord.dispatchCount}); reconcile before retrying`,
              },
            };
          }
          throw new BrokerRefusal(
            "duplicate_submit_blocked",
            `Payment approval ${exactRecord.approvalId} was already finalized (${exactRecord.status}, dispatchCount=${exactRecord.dispatchCount})`,
          );
        }
      }
      const result = await this.authority.invoke(
        principal,
        input.sessionId,
        requestId,
        tool.name,
        args,
        requestSignal,
        input.account,
        input.deliverCredentials === true,
      );
      if (result instanceof DeliveredPreDispatchFailure)
        return { preDispatchFailure: { error: result.error, dispatch: "not_dispatched" } };
      return { result };
    } finally {
      audit(input.sessionId, "command_reply", {
        operation_id: requestId,
        received_at_ms: receivedAtMs,
        reply_at_ms: Date.now(),
        total_ms: Math.round(performance.now() - received),
      });
    }
  }

  /** close: finish an owned session (the `operate_finish` operation). */
  async closeSession(
    principal: BrokerPrincipal,
    params: Record<string, unknown>,
    requestId: string,
  ): Promise<CloseResult> {
    const input = closeSchema.parse(params);
    const tool = findTool("operate_finish", this.tools);
    if (tool === null || !isOperatorCommand(tool.name))
      throw new BrokerRefusal("unknown_tool", "Tool is not an operator command");
    const args = tool.inputSchema.parse(input.args ?? {}) as Record<string, unknown>;
    const result = await this.authority.finish(
      principal,
      input.sessionId,
      requestId,
      args,
      input.account,
    );
    if (result instanceof DeliveredPreDispatchFailure)
      return {
        closed: false,
        preDispatchFailure: { error: result.error, dispatch: "not_dispatched" },
      };
    const closed = closedResult(result);
    if (closed) await this.authority.close(principal, input.sessionId, true);
    return { closed, result };
  }

  busyReadResult(principal: BrokerPrincipal, params: Record<string, unknown>): unknown | undefined {
    const parsed = commandSchema.safeParse(params);
    if (!parsed.success || !["operate_observe", "operate_screenshot"].includes(parsed.data.name))
      return undefined;
    if (parsed.data.args.session_id !== parsed.data.sessionId) return undefined;
    const receipt = this.authority.busyReadReceipt(principal, parsed.data.sessionId);
    return receipt === undefined ? undefined : { result: receipt };
  }

  async disconnect(principal: BrokerPrincipal, explicit = false): Promise<void> {
    for (const [sessionId, entry] of this.replBridges.entries()) {
      if (entry.principal.clientId === principal.clientId && !this.authority.isHandedOff(sessionId)) {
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
    for (const entry of this.replBridges.values()) {
      entry.bridge.close("broker_shutdown");
      entry.cleanup?.();
    }
    this.replBridges.clear();
    for (const cell of this.squirewrightCells.values()) {
      if (cell.driver !== null) {
        await cell.driver.close().catch(() => undefined);
      } else {
        await cell.launchPromise.then((d) => d.close().catch(() => undefined), () => undefined);
      }
    }
    this.squirewrightCells.clear();
    this.legacyActiveProfiles.clear();
    for (const request of this.requestControllers.values())
      request.controller.abort(new BrokerRefusal("broker_lost", "Broker is shutting down"));
    await this.authority.shutdown();
    if (this.ownsConfiguredOtpHelper) {
      this.configuredOtpHelper?.close();
    }
    this.envOtpHelper?.helper.close();
    this.envOtpHelper = undefined;
    this.pendingOtpApprovals.clear();
    if (this.ownerApprovalTokenPath !== undefined) {
      try {
        rmSync(this.ownerApprovalTokenPath, { force: true });
      } catch {
        // Best-effort cleanup of per-run owner approval token file.
      }
    }
    this.ownedJournal?.close();
  }
}
