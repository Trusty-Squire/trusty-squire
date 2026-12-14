// Composition root: wires every package together into an `ApiDeps`
// object the routes consume.
//
// For dev + tests we use in-memory implementations. Production wires
// Prisma-backed equivalents in a separate module (out-of-package).
//
// The native-provision cluster (mandate evaluator, adapter registry,
// run store, approval-token store, native adapters) was sunset in
// 0.8 — the universal browser-driven bot replaced it. What survives:
// account / session / OAuth identity / machine-token /
// captcha-event / inbox / vault.

import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import {
  CredentialVault,
  InMemoryCredentialStore,
  InMemoryVaultAuditStore,
  LocalKMS,
  type CredentialStore,
  type VaultAuditStore,
} from "@trusty-squire/vault";
import { InMemoryAgentSessionStore, type AgentSessionStore } from "../auth/agent.js";
import { InMemoryPairingTokenStore, type PairingTokenStore } from "../auth/pairing-token.js";
import { PrismaPairingTokenStore } from "../auth/prisma-pairing-token.js";
import { PrismaSessionStore } from "../auth/prisma-session-store.js";
import { PrismaAgentSessionStore } from "../auth/prisma-agent-session-store.js";
import { PrismaAccountStore } from "./prisma-account-store.js";
import { PrismaCredentialStore } from "./prisma-credential-store.js";
import { PrismaVaultAuditStore } from "./prisma-vault-audit-store.js";
import { NotifyingVaultAuditStore } from "./vault-notify.js";
import type { EmailForwarder } from "./email-forwarder.js";
import { buildEmailForwarder } from "./webhook-forwarder.js";
import { PrismaEgressGrantStore } from "./prisma-egress-grant-store.js";
import { InMemoryEgressGrantStore, type EgressGrantStore } from "./egress-grant.js";
import {
  InMemoryOAuthIdentityStore,
  PrismaOAuthIdentityStore,
  type OAuthIdentityStore,
} from "./oauth-identity-store.js";
import { getApiPrismaClient } from "./api-prisma-client.js";
import { collectMetrics, makeCachedCollector, type MetricsSnapshot } from "./metrics.js";
import {
  PrismaFunnelStatsStore,
  ZeroFunnelStatsStore,
  type FunnelStatsStore,
} from "./funnel-stats.js";
import { PrismaMachineTokenStore } from "./prisma-machine-tokens.js";
import {
  InMemoryCaptchaEventStore,
  PrismaCaptchaEventStore,
  type CaptchaEventStore,
} from "./captcha-events.js";
import {
  InMemoryDecisionEventStore,
  PrismaDecisionEventStore,
  type DecisionEventStore,
} from "./decision-events.js";
import { RetentionCron } from "./retention-cron.js";
import { InMemorySessionStore, type SessionStore } from "../auth/session.js";
import { InMemoryAccountStore, type AccountStore } from "./in-memory-account-store.js";
import { InMemoryMachineTokenStore, type MachineTokenStore } from "./machine-tokens.js";
import {
  InMemoryE2ECredentialStore,
  type E2ECredentialStore,
} from "./in-memory-e2e-credential-store.js";
import { PrismaE2ECredentialStore } from "./prisma-e2e-credential-store.js";
import {
  InMemoryPaymentAuditStore,
  type PaymentAuditStore,
} from "./in-memory-payment-audit-store.js";
import { PrismaPaymentAuditStore } from "./prisma-payment-audit-store.js";
import {
  InMemoryPendingPaymentApprovalStore,
  type PendingPaymentApprovalStore,
} from "./in-memory-payment-approval-store.js";
import { PrismaPendingPaymentApprovalStore } from "./prisma-payment-approval-store.js";
import {
  InMemoryCredentialMutationApprovalStore,
  type CredentialMutationApprovalStore,
} from "./credential-mutation-approval-store.js";
import { PrismaCredentialMutationApprovalStore } from "./prisma-credential-mutation-approval-store.js";
import {
  InMemoryCardMutationApprovalStore,
  type CardMutationApprovalStore,
} from "./card-mutation-approval-store.js";
import { PrismaCardMutationApprovalStore } from "./prisma-card-mutation-approval-store.js";
import {
  InMemoryCredentialFetchApprovalStore,
  type CredentialFetchApprovalStore,
} from "./credential-fetch-approval-store.js";
import { PrismaCredentialFetchApprovalStore } from "./prisma-credential-fetch-approval-store.js";
import {
  InMemoryTotpReleaseApprovalStore,
  type TotpReleaseApprovalStore,
} from "./totp-release-approval-store.js";
import { PrismaTotpReleaseApprovalStore } from "./prisma-totp-release-approval-store.js";
import {
  InMemoryTelegramLinkTokenStore,
  type TelegramLinkTokenStore,
} from "./in-memory-telegram-link-token-store.js";
import { PrismaTelegramLinkTokenStore } from "./prisma-telegram-link-token-store.js";
import {
  ApprovalWebhookService,
  createApprovalWebhookPoster,
  InMemoryApprovalWebhookStore,
  loopbackWebhooksAllowed,
  type ApprovalWebhookStore,
} from "./approval-webhooks.js";
import { PrismaApprovalWebhookStore } from "./prisma-approval-webhook-store.js";
import {
  InMemorySealedClaimStore,
  PrismaSealedClaimStore,
  type SealedClaimStore,
} from "./sealed-claims.js";
import { readApprovalCard } from "./approval-card.js";
import {
  InMemoryVouchflowDeviceStore,
  PrismaVouchflowDeviceStore,
  type VouchflowDeviceStore,
} from "./vouchflow-device-store.js";
import {
  InMemoryHumanTakeoverStore,
  PrismaHumanTakeoverStore,
  type HumanTakeoverStore,
} from "./human-takeover-store.js";
import { CredentialEditTokenService } from "./credential-edit-token.js";

export interface ApiDeps {
  // Identity / auth
  accountStore: AccountStore;
  sessionStore: SessionStore;
  agentSessionStore: AgentSessionStore;
  pairingTokenStore: PairingTokenStore;
  oauthIdentityStore: OAuthIdentityStore;

  // Panel 1 acquisition-funnel: API-side counts (accounts + tokens).
  funnelStatsStore: FunnelStatsStore;

  // Credentials + inbound mail
  credentialStore: CredentialStore;
  kms: LocalKMS;
  vault: CredentialVault;
  // The SAME (Telegram-notifying) audit store the vault writes through —
  // exposed so the card/payment/grant routes record their lifecycle events
  // into the one audit trail + notification choke point.
  vaultAuditStore: VaultAuditStore;
  e2eCredentialStore: E2ECredentialStore;
  paymentAuditStore: PaymentAuditStore;
  pendingPaymentApprovalStore: PendingPaymentApprovalStore;
  credentialMutationApprovalStore: CredentialMutationApprovalStore;
  // edit_payment_card's approval records — the passkey-gated saved-card
  // edit (browser-side decrypt/re-encrypt; see the store's module header).
  cardMutationApprovalStore: CardMutationApprovalStore;
  // fetch_credential's approval records — the raw-value disclosure path.
  // Separate from the mutation store on purpose (see its module header).
  credentialFetchApprovalStore: CredentialFetchApprovalStore;
  // KMS-sealed single-credential edit session tokens minted on web fetch-approval
  // claim and verified/consumed on unified PATCH /v1/vault/credentials/:id.
  credentialEditTokens: CredentialEditTokenService;
  // Server-derived TOTP release approvals (Vouchflow-gated 2FA codes).
  totpReleaseApprovalStore: TotpReleaseApprovalStore;
  telegramLinkTokenStore: TelegramLinkTokenStore;
  humanTakeoverStore: HumanTakeoverStore;
  // Which Vouchflow signing devices belong to which account — what the
  // sessionless approval ceremonies check the assertion's signer against.
  vouchflowDeviceStore: VouchflowDeviceStore;
  egressGrantStore: EgressGrantStore;
  // Signed decision webhooks: endpoints per agent session, the watched
  // approvals, and the outbound queue the service drains.
  approvalWebhookStore: ApprovalWebhookStore;
  approvalWebhooks: ApprovalWebhookService;
  // SDK reveal and payment approvals bound to the requesting session and key.
  sealedClaimStore: SealedClaimStore;
  machineTokenStore: MachineTokenStore;
  captchaEventStore: CaptchaEventStore;
  decisionEventStore: DecisionEventStore;
  retentionCron: RetentionCron | null;

  // Config
  sessionSecret: string;

  // Bounded DB liveness probe for the /readyz readiness endpoint — a cheap,
  // timeout-capped query so an external monitor catches a wedged DB (the 256MB
  // OOM failure mode). Resolves true when the DB answers, false on error/timeout.
  // Always true for the no-DB in-memory dev path.
  pingDb: (observe?: DbProbeObserver) => Promise<boolean>;

  // Funnel + health gauges for the private Prometheus exporter
  // (metrics-server.ts). Defined only on the Prisma path — the no-DB
  // in-memory dev path has nothing real to count, so it stays undefined
  // and the exporter isn't started. Wrapped in a TTL cache so frequent
  // scrapes don't hammer the DB.
  collectMetrics?: () => Promise<MetricsSnapshot>;

  // Test injection
  now?: () => Date;
  // Shared email forwarder for Telegram → Email notification fallback.
  emailForwarder?: EmailForwarder;
}

export type DbProbeFailureClass = "timeout" | "database_error" | "unknown_error";

export type DbProbeAttempt =
  | {
      attempt: 1 | 2;
      outcome: "success";
      duration_ms: number;
    }
  | {
      attempt: 1 | 2;
      outcome: "failure";
      duration_ms: number;
      failure_class: DbProbeFailureClass;
      error_code?: string;
    };

export type DbProbeObserver = (result: DbProbeAttempt) => void | Promise<void>;

export interface BuildInMemoryDepsOpts {
  sessionSecret: string;
  now?: () => Date;
  emailForwarder?: EmailForwarder;
  // Inbox poll cadence in ms. Tests run with 1ms to keep wait loops fast;
  // omit in prod to use the default 2000ms.
  pollIntervalMs?: number;
}

// Run a bounded liveness probe with a single retry. A genuinely wedged DB fails
// BOTH attempts — the wedge is sustained — so /readyz still goes 503 (within
// ~2×timeout). A momentary blip — a checkpoint write, a GC pause on the API
// machine, a one-off network hiccup — clears on the retry, so a single 2s flap
// no longer pages an on-call human for a service that self-recovers in seconds.
export async function probeWithRetry(
  probe: () => Promise<void>,
  retryDelayMs: number,
  observe?: DbProbeObserver,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const startedAt = performance.now();
    try {
      await probe();
      notifyProbeObserver(observe, {
        attempt: (attempt + 1) as 1 | 2,
        outcome: "success",
        duration_ms: elapsedMs(startedAt),
      });
      return true;
    } catch (error) {
      const failure = classifyDbProbeFailure(error);
      notifyProbeObserver(observe, {
        attempt: (attempt + 1) as 1 | 2,
        outcome: "failure",
        duration_ms: elapsedMs(startedAt),
        failure_class: failure.failure_class,
        ...(failure.error_code !== undefined ? { error_code: failure.error_code } : {}),
      });
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  return false;
}

class DbProbeTimeoutError extends Error {
  override readonly name = "DbProbeTimeoutError";
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
}

function classifyDbProbeFailure(error: unknown): {
  failure_class: DbProbeFailureClass;
  error_code?: string;
} {
  if (error instanceof DbProbeTimeoutError || getErrorName(error) === "DbProbeTimeoutError") {
    return { failure_class: "timeout" };
  }

  const errorCode = getSafePrismaErrorCode(error);
  if (error instanceof Error || errorCode !== undefined) {
    return {
      failure_class: "database_error",
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    };
  }
  return { failure_class: "unknown_error" };
}

function getErrorName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("name" in error)) return undefined;
  return typeof error.name === "string" ? error.name : undefined;
}

function getSafePrismaErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" && /^P\d{4}$/.test(code) ? code : undefined;
}

function notifyProbeObserver(observe: DbProbeObserver | undefined, result: DbProbeAttempt): void {
  if (observe === undefined) return;
  try {
    const observation = observe(result);
    if (observation !== undefined) {
      void observation.catch(() => {
        // Diagnostics must never turn a healthy database probe into an outage.
      });
    }
  } catch {
    // Diagnostics must never turn a healthy database probe into an outage.
  }
}

export function buildInMemoryDeps(opts: BuildInMemoryDepsOpts): ApiDeps {
  // Auth Prisma client — loaded once and shared across the account,
  // session, agent-session, pairing-token, and machine-token stores.
  // Conditional on AUTH_DATABASE_URL so tests/local dev use the
  // in-memory stores.
  const authDatabaseUrl = process.env.AUTH_DATABASE_URL;
  const authPrisma =
    authDatabaseUrl !== undefined && authDatabaseUrl.length > 0
      ? getApiPrismaClient(authDatabaseUrl)
      : null;

  const accountStore: AccountStore =
    authPrisma !== null ? new PrismaAccountStore(authPrisma) : new InMemoryAccountStore();
  const sessionStore: SessionStore =
    authPrisma !== null ? new PrismaSessionStore(authPrisma) : new InMemorySessionStore();
  const agentSessionStore: AgentSessionStore =
    authPrisma !== null ? new PrismaAgentSessionStore(authPrisma) : new InMemoryAgentSessionStore();

  const pairingTokenStore: PairingTokenStore =
    authPrisma !== null ? new PrismaPairingTokenStore(authPrisma) : new InMemoryPairingTokenStore();

  const oauthIdentityStore: OAuthIdentityStore =
    authPrisma !== null
      ? new PrismaOAuthIdentityStore(authPrisma)
      : new InMemoryOAuthIdentityStore();

  const credentialStore: CredentialStore =
    authPrisma !== null ? new PrismaCredentialStore(authPrisma) : new InMemoryCredentialStore();
  const emailForwarder = buildEmailForwarder(opts.emailForwarder);
  // Lifecycle notifications ride the audit write (vault-notify.ts) via
  // Telegram primary → Email fallback: wrapping here means every audit producer
  // shares one notification choke point.
  const persistedVaultAuditStore: VaultAuditStore =
    authPrisma !== null ? new PrismaVaultAuditStore(authPrisma) : new InMemoryVaultAuditStore();
  const vaultAuditStore: VaultAuditStore = new NotifyingVaultAuditStore(
    persistedVaultAuditStore,
    accountStore,
    undefined,
    emailForwarder,
  );
  let e2eCredentialStore: E2ECredentialStore;
  const vouchflowDeviceStore: VouchflowDeviceStore =
    authPrisma !== null
      ? new PrismaVouchflowDeviceStore(authPrisma)
      : new InMemoryVouchflowDeviceStore();
  let pendingPaymentApprovalStore: PendingPaymentApprovalStore;
  let credentialMutationApprovalStore: CredentialMutationApprovalStore;
  let cardMutationApprovalStore: CardMutationApprovalStore;
  let credentialFetchApprovalStore: CredentialFetchApprovalStore;
  let totpReleaseApprovalStore: TotpReleaseApprovalStore;
  if (authPrisma !== null) {
    e2eCredentialStore = new PrismaE2ECredentialStore(authPrisma);
    pendingPaymentApprovalStore = new PrismaPendingPaymentApprovalStore(authPrisma);
    credentialMutationApprovalStore = new PrismaCredentialMutationApprovalStore(authPrisma);
    cardMutationApprovalStore = new PrismaCardMutationApprovalStore(authPrisma);
    credentialFetchApprovalStore = new PrismaCredentialFetchApprovalStore(
      authPrisma,
      opts.now ?? (() => new Date()),
    );
    totpReleaseApprovalStore = new PrismaTotpReleaseApprovalStore(
      authPrisma,
      opts.now ?? (() => new Date()),
    );
  } else {
    const inMemoryE2ECredentialStore = new InMemoryE2ECredentialStore(opts.now);
    e2eCredentialStore = inMemoryE2ECredentialStore;
    pendingPaymentApprovalStore = new InMemoryPendingPaymentApprovalStore(
      inMemoryE2ECredentialStore,
      opts.now,
    );
    credentialMutationApprovalStore = new InMemoryCredentialMutationApprovalStore(
      credentialStore,
      persistedVaultAuditStore,
      opts.now ?? (() => new Date()),
      vouchflowDeviceStore,
    );
    cardMutationApprovalStore = new InMemoryCardMutationApprovalStore(
      inMemoryE2ECredentialStore,
      persistedVaultAuditStore,
      opts.now ?? (() => new Date()),
    );
    credentialFetchApprovalStore = new InMemoryCredentialFetchApprovalStore(
      opts.now ?? (() => new Date()),
    );
    totpReleaseApprovalStore = new InMemoryTotpReleaseApprovalStore(
      opts.now ?? (() => new Date()),
      vaultAuditStore,
      persistedVaultAuditStore instanceof InMemoryVaultAuditStore
        ? persistedVaultAuditStore
        : undefined,
    );
  }
  const paymentAuditStore: PaymentAuditStore =
    authPrisma !== null
      ? new PrismaPaymentAuditStore(authPrisma)
      : new InMemoryPaymentAuditStore(opts.now);
  const telegramLinkTokenStore: TelegramLinkTokenStore =
    authPrisma !== null
      ? new PrismaTelegramLinkTokenStore(authPrisma)
      : new InMemoryTelegramLinkTokenStore(opts.now);
  const humanTakeoverStore: HumanTakeoverStore =
    authPrisma !== null
      ? new PrismaHumanTakeoverStore(authPrisma)
      : new InMemoryHumanTakeoverStore();
  // Panel 1 funnel: Prisma-backed when the auth DB is wired, else a
  // zero store (the funnel is a prod operator feature).
  const funnelStatsStore: FunnelStatsStore =
    authPrisma !== null ? new PrismaFunnelStatsStore(authPrisma) : new ZeroFunnelStatsStore();

  // Egress grants: Prisma-backed when the auth DB is wired, else in-memory.
  // Grants are re-mintable, so in-memory loss on restart is tolerable in dev;
  // production persists so a deployed workload's grant survives an API redeploy.
  const egressGrantStore: EgressGrantStore =
    authPrisma !== null ? new PrismaEgressGrantStore(authPrisma) : new InMemoryEgressGrantStore();

  // KMS master key — wraps every credential's KEK. In PRODUCTION it MUST come
  // from LOCAL_KMS_KEY and MUST NOT be the hardcoded dev key: that key is a
  // constant in this open-source repo, so encrypting the prod vault under it
  // makes every stored secret decryptable by anyone with the repo + the DB.
  // Fail closed in prod (mirrors the SESSION_JWT_SECRET guard); the hardcoded
  // 0x7f key survives ONLY for the no-key dev/test path (disposable data).
  let kms: LocalKMS;
  if (process.env.NODE_ENV === "production") {
    if ((process.env.LOCAL_KMS_KEY ?? "").length === 0) {
      throw new Error(
        "LOCAL_KMS_KEY must be set in production — refusing to encrypt the vault " +
          "with a non-durable/dev key. Generate one: " +
          `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
      );
    }
    kms = LocalKMS.fromEnv();
  } else if ((process.env.LOCAL_KMS_KEY ?? "").length > 0) {
    // Non-prod but an explicit key is set (a dev pointing at a real DB) — honor it.
    kms = LocalKMS.fromEnv();
  } else {
    // No key + non-prod: deterministic dev/test key, no env required. The data
    // is in-memory/disposable here; never reached in production.
    kms = LocalKMS.withFixedKey(Buffer.alloc(32, 0x7f));
  }
  const vault = new CredentialVault({
    store: credentialStore,
    audit: vaultAuditStore,
    kms,
    proxyAuditFailureMode: "best_effort",
  });

  const machineTokenStore: MachineTokenStore =
    authPrisma !== null ? new PrismaMachineTokenStore(authPrisma) : new InMemoryMachineTokenStore();

  const captchaEventStore: CaptchaEventStore =
    authPrisma !== null ? new PrismaCaptchaEventStore(authPrisma) : new InMemoryCaptchaEventStore();

  const decisionEventStore: DecisionEventStore =
    authPrisma !== null
      ? new PrismaDecisionEventStore(authPrisma)
      : new InMemoryDecisionEventStore();

  const retentionCron: RetentionCron | null =
    authPrisma !== null
      ? new RetentionCron({
          authPrisma: authPrisma ?? undefined,
          // The sweep settles lapsed fetch approvals into the reveal ledger
          // before deleting them; without the audit sink it would drop them.
          vaultAuditStore,
          ...(opts.now !== undefined ? { now: opts.now } : {}),
        })
      : null;

  const pingDb = async (observe?: DbProbeObserver): Promise<boolean> => {
    // No DB wired (in-memory dev/test) → always ready.
    if (authPrisma === null) return true;
    // Cheap DB touch (the narrowed client has no $queryRaw); time-capped so a
    // wedged/unreachable DB fails fast instead of hanging the probe.
    const probe = async (): Promise<void> => {
      await Promise.race([
        authPrisma.machineToken.count({ where: { token: "__readyz_probe__" } }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new DbProbeTimeoutError("database probe timed out")), 2000),
        ),
      ]);
    };
    // One retry absorbs a single transient blip; a real wedge fails both.
    return probeWithRetry(probe, 250, observe);
  };

  // Metrics exporter only makes sense against a real DB. 15s TTL matches a
  // typical Prometheus scrape interval, so back-to-back scrapes share one
  // count pass.
  const collectMetricsFn: (() => Promise<MetricsSnapshot>) | undefined =
    authPrisma !== null
      ? makeCachedCollector(
          () => collectMetrics(authPrisma, pingDb),
          15000,
          () => Date.now(),
        )
      : undefined;

  const approvalWebhookStore: ApprovalWebhookStore =
    authPrisma !== null
      ? new PrismaApprovalWebhookStore(authPrisma)
      : new InMemoryApprovalWebhookStore(opts.now);
  const clock = opts.now ?? (() => new Date());
  const credentialEditTokens = new CredentialEditTokenService(kms, clock);
  const sealedClaimStore: SealedClaimStore =
    authPrisma !== null
      ? new PrismaSealedClaimStore(authPrisma)
      : new InMemorySealedClaimStore(clock);
  const cardDeps = {
    pendingPaymentApprovalStore,
    credentialFetchApprovalStore,
    credentialMutationApprovalStore,
    cardMutationApprovalStore,
    e2eCredentialStore,
    paymentAuditStore,
  };
  const approvalWebhooks = new ApprovalWebhookService({
    store: approvalWebhookStore,
    readCard: (accountId, id, kind) => readApprovalCard(cardDeps, accountId, id, clock(), kind),
    // Endpoint secrets are derived from this key and a per-endpoint salt.
    signingKey: process.env.APPROVAL_WEBHOOK_SIGNING_KEY ?? opts.sessionSecret,
    now: clock,
    post: createApprovalWebhookPoster({ allowPrivate: loopbackWebhooksAllowed() }),
    log: (event, detail) => console.log(JSON.stringify({ event, ...detail })),
  });

  return {
    approvalWebhookStore,
    approvalWebhooks,
    sealedClaimStore,
    accountStore,
    sessionStore,
    agentSessionStore,
    funnelStatsStore,
    pairingTokenStore,
    oauthIdentityStore,
    credentialStore,
    kms,
    vault,
    vaultAuditStore,
    e2eCredentialStore,
    paymentAuditStore,
    pendingPaymentApprovalStore,
    credentialMutationApprovalStore,
    cardMutationApprovalStore,
    credentialFetchApprovalStore,
    credentialEditTokens,
    totpReleaseApprovalStore,
    telegramLinkTokenStore,
    humanTakeoverStore,
    vouchflowDeviceStore,
    egressGrantStore,
    machineTokenStore,
    captchaEventStore,
    decisionEventStore,
    retentionCron,
    sessionSecret: opts.sessionSecret,
    emailForwarder,
    pingDb,
    ...(collectMetricsFn !== undefined ? { collectMetrics: collectMetricsFn } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
}
