// Telegram notifications for vault LIFECYCLE events, implemented as a
// VaultAuditStore decorator. Every audit write — from the vault package
// (credential store/rotate/delete) and from the card/payment/grant routes —
// flows through record(), so notification coverage cannot drift from the
// audit trail: if an event is auditable, it is notifiable from this one
// choke point.
//
// Deliberately NOTIFIED (rare, user-significant):
//   credential stored / rotated / deleted / restored,
//   card stored / deleted, payment executed or attempted, grant minted / revoked.
// Deliberately EXCLUDED (per-event pushes would be spam):
//   ACCESS events — vault.credential_retrieved, vault.proxy_executed,
//   vault.proxy_rejected. A future access DIGEST (batched summary behind a
//   per-account opt-in, default OFF) is the right shape for those; a
//   per-access push is not, so do not add these types to NOTIFY_TYPES.
//   Also excluded as pure metadata churn: renamed, field_added, collapsed.
//
// Sends are fire-and-forget: a Telegram outage must never fail or delay
// the vault operation that emitted the event.

import type {
  VaultAuditEventInput,
  VaultAuditListOptions,
  VaultAuditPayload,
  VaultAuditRecord,
  VaultAuditStore,
  VaultAuditType,
} from "@trusty-squire/vault";
import { VAULT_AUDIT_TYPES } from "@trusty-squire/vault";
import type { AccountStore } from "./in-memory-account-store.js";
import type { EmailForwarder } from "./email-forwarder.js";
import { cardName, credentialName } from "./approval-display.js";
import { approvalAmountLabel } from "./money.js";
import { sendTelegramMessage } from "./telegram.js";
import { notifyAccountUser } from "./user-notify.js";

const NOTIFY_TYPES: ReadonlySet<VaultAuditType> = new Set([
  VAULT_AUDIT_TYPES.stored,
  VAULT_AUDIT_TYPES.rotated,
  VAULT_AUDIT_TYPES.deleted,
  VAULT_AUDIT_TYPES.restored,
  VAULT_AUDIT_TYPES.cardStored,
  VAULT_AUDIT_TYPES.cardDeleted,
  VAULT_AUDIT_TYPES.paymentExecuted,
  VAULT_AUDIT_TYPES.grantMinted,
  VAULT_AUDIT_TYPES.grantRevoked,
]);

const PAYMENT_STATUS_LABELS = new Map([
  ["merchant_order_confirmed", "confirmed"],
  ["merchant_order_failed", "failed"],
  ["payment_place_order_attempted", "submitted"],
  ["payment_3ds_authenticated_pending_order", "needs check"],
]);

// Only display metadata leaves the audit store in these alerts.
export function formatVaultEventMessage(event: VaultAuditEventInput): string {
  const p = event.payload;
  const subject = credentialName(p.service ?? null, p.label ?? "default");
  switch (event.type) {
    case VAULT_AUDIT_TYPES.stored:
      return `🔑 Credential saved · ${subject}`;
    case VAULT_AUDIT_TYPES.rotated:
      return `♻️ Credential rotated · ${subject}`;
    case VAULT_AUDIT_TYPES.deleted:
      return p.purpose === "user:revoke_all"
        ? `🛑 Credential revoked (kill-switch) · ${subject}`
        : `🗑️ Credential deleted · ${subject}`;
    case VAULT_AUDIT_TYPES.restored:
      return `↩️ Credential restored · ${subject}`;
    case VAULT_AUDIT_TYPES.cardStored:
      return `💳 Card added · ${cardName({ label: p.label ?? "Card", last4: p.last4 ?? null })}`;
    case VAULT_AUDIT_TYPES.cardDeleted:
      return `🗑️ Card removed · ${cardName({ label: p.label ?? "Card", last4: p.last4 ?? null })}`;
    case VAULT_AUDIT_TYPES.paymentExecuted: {
      const status = p.payment_status ?? "executed";
      const label = PAYMENT_STATUS_LABELS.get(status) ??
        (status.toLowerCase().replace(/^payment_/, "").replaceAll("_", " ").trim() || "executed");
      const needsAttention = status === "payment_3ds_authenticated_pending_order" ||
        /fail|declin|reject|outcome_unknown|needs check/i.test(status);
      const glyph = needsAttention ? "⚠️" : "💸";
      const amount = p.amount_cents !== undefined && p.currency !== undefined
        ? ` · ${approvalAmountLabel(p.amount_cents, p.currency, p.item)}`
        : "";
      return `${glyph} Payment ${label} · ${p.merchant ?? "unknown merchant"}${amount}${p.last4 ? ` ··${p.last4}` : ""}`;
    }
    case VAULT_AUDIT_TYPES.grantMinted:
      return `🔗 Egress grant minted · ${subject}`;
    case VAULT_AUDIT_TYPES.grantRevoked:
      return `⛔ Egress grant revoked · ${subject}`;
    default:
      return `Vault event · ${subject}`;
  }
}

export type TelegramSend = (chatId: string, text: string) => Promise<boolean>;

export async function recordVaultAuditAfterPersist(
  store: VaultAuditStore,
  event: VaultAuditEventInput,
  logger: {
    error(bindings: Record<string, unknown>, message?: string): void;
  },
): Promise<void> {
  try {
    await store.record(event);
  } catch (err) {
    try {
      logger.error(
        {
          marker: "vault-audit-write-failed",
          type: event.type,
          reference: event.payload.reference,
          err,
        },
        "vault-audit-write-failed",
      );
    } catch {}
  }
}

export function notifyVaultAuditAfterCommit(
  store: VaultAuditStore,
  event: VaultAuditEventInput,
): void {
  if (store instanceof NotifyingVaultAuditStore) {
    store.notifyRecorded(event);
  }
}

export class NotifyingVaultAuditStore implements VaultAuditStore {
  constructor(
    private readonly inner: VaultAuditStore,
    private readonly accounts: AccountStore,
    private readonly send: TelegramSend = sendTelegramMessage,
    private readonly emailForwarder?: EmailForwarder,
  ) {}

  async record(event: VaultAuditEventInput): Promise<void> {
    await this.inner.record(event);
    this.notifyRecorded(event);
  }

  notifyRecorded(event: VaultAuditEventInput): void {
    if (!NOTIFY_TYPES.has(event.type)) return;
    void this.notify(event).catch(() => {});
  }

  private async notify(event: VaultAuditEventInput): Promise<void> {
    const account = await this.accounts.findAccountById(event.account_id);
    if (account === null) return;
    const message = formatVaultEventMessage(event);
    await notifyAccountUser(
      {
        account,
        telegramText: message,
        emailSubject: `Trusty Squire: ${message.replace(/^[^\p{L}\p{N}]+/u, "")}`,
        emailText: `${message}\n\nManage notifications or pair an approval device in your Trusty Squire Vault settings.\n\n— Trusty Squire`,
      },
      {
        telegramSender: this.send,
        ...(this.emailForwarder !== undefined ? { emailForwarder: this.emailForwarder } : {}),
      },
    );
  }

  amend(id: string, patch: Partial<VaultAuditPayload>): Promise<void> {
    return this.inner.amend(id, patch);
  }

  countRecentRetrievals(accountId: string, since: Date): Promise<number> {
    return this.inner.countRecentRetrievals(accountId, since);
  }

  list(accountId: string, opts?: VaultAuditListOptions): Promise<VaultAuditRecord[]> {
    return this.inner.list(accountId, opts);
  }

  listProxyDailyTotals(
    accountId: string,
    opts?: { before?: Date; reference?: string; limit?: number },
  ) {
    return this.inner.listProxyDailyTotals?.(accountId, opts) ?? Promise.resolve([]);
  }

  exportProxyDailyTotals(accountId: string) {
    return this.inner.exportProxyDailyTotals?.(accountId) ?? Promise.resolve([]);
  }

  exportAll(accountId: string): Promise<VaultAuditRecord[]> {
    return this.inner.exportAll(accountId);
  }

  purgeAccount(accountId: string): Promise<number> {
    return this.inner.purgeAccount(accountId);
  }
}
