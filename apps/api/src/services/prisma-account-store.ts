// Postgres-backed AccountStore.
//
// Conforms to the same AccountStore interface as InMemoryAccountStore;
// production wires this when AUTH_DATABASE_URL is set. Until this
// existed, accounts lived only in memory and were wiped on every API
// restart/redeploy.

import { ulid } from "ulid";
import type { ApiPrismaClient } from "./api-prisma-client.js";
import type {
  AccountPreferencesSnapshot,
  AccountRecord,
  AccountStore,
  OnboardingConsentPatch,
  SubscriptionPatch,
  UpdatePreferencesResult,
} from "./in-memory-account-store.js";

export class PrismaAccountStore implements AccountStore {
  constructor(private readonly prisma: ApiPrismaClient) {}

  async createAccount(email: string, displayName: string): Promise<AccountRecord> {
    // Idempotent on email — mirrors the in-memory store, which returns
    // the existing account rather than creating a duplicate.
    const existing = await this.prisma.account.findUnique({ where: { email } });
    if (existing !== null) return this.toAccount(existing);
    const row = await this.prisma.account.create({
      data: {
        id: ulid(),
        email,
        display_name: displayName,
        default_vault: null,
        created_at: new Date(),
      },
    });
    return this.toAccount(row);
  }

  async findAccountByEmail(email: string): Promise<AccountRecord | null> {
    const row = await this.prisma.account.findUnique({ where: { email } });
    return row === null ? null : this.toAccount(row);
  }

  async findAccountById(id: string): Promise<AccountRecord | null> {
    const row = await this.prisma.account.findUnique({ where: { id } });
    return row === null ? null : this.toAccount(row);
  }

  async findAccountByStripeCustomerId(customerId: string): Promise<AccountRecord | null> {
    // findFirst, not findUnique: stripe_customer_id isn't a DB-unique column
    // (see schema note). Uniqueness holds by construction — the webhook is the
    // only writer and maps one Stripe customer to one account.
    const row = await this.prisma.account.findFirst({
      where: { stripe_customer_id: customerId },
    });
    return row === null ? null : this.toAccount(row);
  }

  async setSubscription(accountId: string, patch: SubscriptionPatch): Promise<void> {
    // Only `subscription_status` is mandatory; the ids/period are written
    // when present (create/renew) and left untouched on a bare status flip.
    await this.prisma.account.update({
      where: { id: accountId },
      data: {
        subscription_status: patch.subscription_status,
        ...(patch.stripe_customer_id !== undefined
          ? { stripe_customer_id: patch.stripe_customer_id }
          : {}),
        ...(patch.subscription_id !== undefined
          ? { subscription_id: patch.subscription_id }
          : {}),
        ...(patch.current_period_end !== undefined
          ? { current_period_end: patch.current_period_end }
          : {}),
        ...(patch.cancel_at !== undefined ? { cancel_at: patch.cancel_at } : {}),
      },
    });
  }

  async setTelegramChatId(accountId: string, chatId: string | null): Promise<void> {
    await this.prisma.account.update({
      where: { id: accountId },
      data: { telegram_chat_id: chatId },
    });
  }

  async setBrowserProxyUrlEnc(accountId: string, encryptedUrl: string | null): Promise<void> {
    await this.prisma.account.update({
      where: { id: accountId },
      data: { browser_proxy_url_enc: encryptedUrl },
    });
  }

  private snapshotPreferences(row: {
    consent_registry_enabled?: boolean | null;
    consent_inbox_otp?: boolean | null;
    preferences_revision?: number;
  }): AccountPreferencesSnapshot {
    return {
      registry_enabled: row.consent_registry_enabled === true,
      consent_operator_inbox_otp: row.consent_inbox_otp !== false,
      revision: row.preferences_revision ?? 0,
    };
  }

  async recordOnboardingConsent(
    accountId: string,
    patch: OnboardingConsentPatch,
    expectedRevision: number,
  ): Promise<UpdatePreferencesResult> {
    const existing = await this.prisma.account.findUnique({ where: { id: accountId } });
    if (existing === null) {
      return {
        ok: false,
        current: { registry_enabled: false, consent_operator_inbox_otp: true, revision: 0 },
      };
    }
    const currentRevision = existing.preferences_revision ?? 0;
    if (currentRevision !== expectedRevision) {
      return { ok: false, current: this.snapshotPreferences(existing) };
    }
    const prevInbox = existing.consent_inbox_otp !== false;
    const prevRegistry = existing.consent_registry_enabled === true;
    const inboxChanged =
      patch.consent_inbox_otp !== undefined && prevInbox !== patch.consent_inbox_otp;
    const registryChanged =
      patch.consent_registry_enabled !== undefined &&
      prevRegistry !== (patch.consent_registry_enabled === true);
    const prefChanged = inboxChanged || registryChanged;
    const data: Record<string, unknown> = {
      tos_accepted_at: patch.tos_accepted_at,
      tos_version: patch.tos_version,
      consent_captcha_solver: patch.consent_captcha_solver,
      ...(patch.consent_inbox_otp !== undefined
        ? { consent_inbox_otp: patch.consent_inbox_otp }
        : {}),
      ...(patch.consent_registry_enabled !== undefined
        ? { consent_registry_enabled: patch.consent_registry_enabled }
        : {}),
      ...(prefChanged ? { preferences_revision: { increment: 1 } } : {}),
    };
    const nextSnapshot: AccountPreferencesSnapshot = {
      registry_enabled:
        (patch.consent_registry_enabled !== undefined
          ? patch.consent_registry_enabled
          : existing.consent_registry_enabled) === true,
      consent_operator_inbox_otp:
        (patch.consent_inbox_otp !== undefined
          ? patch.consent_inbox_otp
          : existing.consent_inbox_otp) !== false,
      revision: prefChanged ? expectedRevision + 1 : expectedRevision,
    };
    if (this.prisma.account.updateMany !== undefined) {
      const result = await this.prisma.account.updateMany({
        where: { id: accountId, preferences_revision: expectedRevision },
        data,
      });
      if (result.count === 0) {
        const latest = await this.prisma.account.findUnique({ where: { id: accountId } });
        return {
          ok: false,
          current:
            latest !== null
              ? this.snapshotPreferences(latest)
              : this.snapshotPreferences(existing),
        };
      }
      return { ok: true, preferences: nextSnapshot };
    }
    const updated = await this.prisma.account.update({
      where: { id: accountId },
      data,
    });
    return { ok: true, preferences: this.snapshotPreferences(updated) };
  }

  async updatePreferences(
    accountId: string,
    patch: { consent_registry_enabled?: boolean; consent_inbox_otp?: boolean },
    expectedRevision: number,
  ): Promise<UpdatePreferencesResult> {
    const existing = await this.prisma.account.findUnique({ where: { id: accountId } });
    if (existing === null) {
      return {
        ok: false,
        current: { registry_enabled: false, consent_operator_inbox_otp: true, revision: 0 },
      };
    }
    const currentRevision = existing.preferences_revision ?? 0;
    if (currentRevision !== expectedRevision) {
      return { ok: false, current: this.snapshotPreferences(existing) };
    }
    const data: Record<string, unknown> = {};
    if (
      patch.consent_registry_enabled !== undefined &&
      (existing.consent_registry_enabled === true) !== patch.consent_registry_enabled
    ) {
      data.consent_registry_enabled = patch.consent_registry_enabled;
    }
    if (
      patch.consent_inbox_otp !== undefined &&
      (existing.consent_inbox_otp !== false) !== patch.consent_inbox_otp
    ) {
      data.consent_inbox_otp = patch.consent_inbox_otp;
    }
    if (Object.keys(data).length === 0) {
      return { ok: true, preferences: this.snapshotPreferences(existing) };
    }
    const nextSnapshot: AccountPreferencesSnapshot = {
      registry_enabled:
        (patch.consent_registry_enabled ?? existing.consent_registry_enabled) === true,
      consent_operator_inbox_otp:
        (patch.consent_inbox_otp ?? existing.consent_inbox_otp) !== false,
      revision: expectedRevision + 1,
    };
    if (this.prisma.account.updateMany !== undefined) {
      const result = await this.prisma.account.updateMany({
        where: { id: accountId, preferences_revision: expectedRevision },
        data: {
          ...data,
          preferences_revision: { increment: 1 },
        },
      });
      if (result.count === 0) {
        const latest = await this.prisma.account.findUnique({ where: { id: accountId } });
        return {
          ok: false,
          current:
            latest !== null
              ? this.snapshotPreferences(latest)
              : this.snapshotPreferences(existing),
        };
      }
      return { ok: true, preferences: nextSnapshot };
    }
    const updated = await this.prisma.account.update({
      where: { id: accountId },
      data: {
        ...data,
        preferences_revision: { increment: 1 },
      },
    });
    return { ok: true, preferences: this.snapshotPreferences(updated) };
  }

  async deleteAccount(accountId: string): Promise<void> {
    // The schema declares onDelete: Cascade from Account on OAuthIdentity,
    // WebSession, and AgentSession — deleting the row tears those down with
    // it. Credentials + vault audit are not FK-linked and are purged
    // separately by the caller.
    try {
      await this.prisma.account.delete({ where: { id: accountId } });
    } catch (err) {
      // P2025 = record not found. Idempotent, same as the in-memory store.
      if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2025") {
        return;
      }
      throw err;
    }
  }

  private toAccount(row: {
    id: string;
    email: string;
    display_name: string;
    default_vault: string | null;
    created_at: Date;
    stripe_customer_id: string | null;
    subscription_status: string;
    subscription_id: string | null;
    current_period_end: Date | null;
    cancel_at: Date | null;
    telegram_chat_id: string | null;
    tos_accepted_at?: Date | null;
    tos_version?: string | null;
    consent_inbox_otp?: boolean | null;
    consent_captcha_solver?: boolean | null;
    consent_registry_enabled?: boolean | null;
    preferences_revision?: number;
    browser_proxy_url_enc?: string | null;
  }): AccountRecord {
    return {
      id: row.id,
      email: row.email,
      display_name: row.display_name,
      default_vault: row.default_vault,
      created_at: row.created_at,
      stripe_customer_id: row.stripe_customer_id,
      subscription_status: row.subscription_status,
      subscription_id: row.subscription_id,
      current_period_end: row.current_period_end,
      cancel_at: row.cancel_at,
      telegram_chat_id: row.telegram_chat_id,
      tos_accepted_at: row.tos_accepted_at ?? null,
      tos_version: row.tos_version ?? null,
      consent_inbox_otp: row.consent_inbox_otp ?? null,
      consent_captcha_solver: row.consent_captcha_solver ?? null,
      consent_registry_enabled: row.consent_registry_enabled ?? null,
      preferences_revision: row.preferences_revision ?? 0,
      browser_proxy_url_enc: row.browser_proxy_url_enc ?? null,
    };
  }
}
