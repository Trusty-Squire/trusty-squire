// Minimal in-memory Account storage for the API.
//
// Covers Account-scoped data the API gateway owns (account row + Stripe
// billing state). The mandate-store + device-attestation (Vouchflow)
// machinery was retired. Tests + dev use this store; the Prisma-backed
// equivalent lives in prisma-account-store.ts.

import { ulid } from "ulid";

export interface AccountRecord {
  id: string;
  email: string;
  display_name: string;
  default_vault: string | null;
  created_at: Date;
  // Stripe billing. `subscription_status` ("free" by default) reflects the
  // paid tier; written only by the Stripe webhook path.
  stripe_customer_id: string | null;
  subscription_status: string;
  subscription_id: string | null;
  current_period_end: Date | null;
  // Scheduled cancellation date (cancel-at-period-end); null = not cancelling.
  cancel_at: Date | null;
  // Telegram chat linked via /v1/telegram/link + the bot's /start deep
  // link. null = not linked.
  telegram_chat_id: string | null;
  tos_accepted_at?: Date | null;
  tos_version?: string | null;
  consent_inbox_otp?: boolean | null;
  consent_captcha_solver?: boolean | null;
  consent_registry_enabled?: boolean | null;
  preferences_revision?: number;
  // Encrypted default browser proxy URL (LocalKMS AES-256-GCM base64 blob).
  // null = direct egress.
  browser_proxy_url_enc?: string | null;
}

export interface OnboardingConsentPatch {
  tos_accepted_at: Date;
  tos_version: string;
  consent_inbox_otp?: boolean;
  consent_captcha_solver: boolean;
  consent_registry_enabled?: boolean | null;
}

// The subset of billing fields the Stripe webhook updates. `subscription_status`
// is always set; the ids/period are present on create/renew, absent (left as-is)
// on a bare status flip. `cancel_at` is written explicitly (Date or null) on
// subscription.updated so a resume clears it — pass it to set, omit to leave.
export interface SubscriptionPatch {
  stripe_customer_id?: string;
  subscription_status: string;
  subscription_id?: string | null;
  current_period_end?: Date | null;
  cancel_at?: Date | null;
}

export interface AccountPreferencesSnapshot {
  registry_enabled: boolean;
  consent_operator_inbox_otp: boolean;
  revision: number;
}

export type UpdatePreferencesResult =
  | { ok: true; preferences: AccountPreferencesSnapshot }
  | { ok: false; current: AccountPreferencesSnapshot };

export interface AccountStore {
  createAccount(email: string, displayName: string): Promise<AccountRecord>;
  findAccountByEmail(email: string): Promise<AccountRecord | null>;
  findAccountById(id: string): Promise<AccountRecord | null>;
  // Stripe billing. The webhook maps a Stripe customer back to the account
  // on subscription.updated/deleted (which only carry the customer id), then
  // writes the new billing state.
  findAccountByStripeCustomerId(customerId: string): Promise<AccountRecord | null>;
  setSubscription(accountId: string, patch: SubscriptionPatch): Promise<void>;
  // Telegram linking — the webhook sets this once the /start deep link
  // is consumed; DELETE /v1/telegram/link clears it back to null.
  // Idempotent: setting the same value (including null) is a no-op re-set.
  setTelegramChatId(accountId: string, chatId: string | null): Promise<void>;
  // Default browser proxy URL encrypted via LocalKMS (base64 blob).
  // Passing null clears the configured proxy back to direct egress.
  setBrowserProxyUrlEnc(accountId: string, encryptedUrl: string | null): Promise<void>;
  // Atomically record onboarding Terms & permissions acceptance only when the
  // account's current preferences_revision equals expectedRevision. Omitted
  // preference fields are left untouched.
  recordOnboardingConsent?(
    accountId: string,
    patch: OnboardingConsentPatch,
    expectedRevision: number,
  ): Promise<UpdatePreferencesResult>;
  // Atomically update mutable install preferences only when the account's
  // current preferences_revision equals expectedRevision. Never touches ToS
  // acceptance timestamps or captcha consent.
  updatePreferences?(
    accountId: string,
    patch: { consent_registry_enabled?: boolean; consent_inbox_otp?: boolean },
    expectedRevision: number,
  ): Promise<UpdatePreferencesResult>;
  // Irreversibly delete the account identity. In Postgres this cascades to
  // OAuth identities and web/agent sessions (FK onDelete: Cascade).
  // Idempotent — deleting a missing account is a no-op.
  deleteAccount(accountId: string): Promise<void>;
}

export class InMemoryAccountStore implements AccountStore {
  private readonly accounts = new Map<string, AccountRecord>();
  private readonly accountsByEmail = new Map<string, string>();

  async createAccount(email: string, displayName: string): Promise<AccountRecord> {
    const existing = this.accountsByEmail.get(email.toLowerCase());
    if (existing !== undefined) {
      const acc = this.accounts.get(existing);
      if (acc !== undefined) return { ...acc };
    }
    const acc: AccountRecord = {
      id: ulid(),
      email,
      display_name: displayName,
      default_vault: null,
      created_at: new Date(),
      stripe_customer_id: null,
      subscription_status: "free",
      subscription_id: null,
      current_period_end: null,
      cancel_at: null,
      telegram_chat_id: null,
      tos_accepted_at: null,
      tos_version: null,
      consent_inbox_otp: null,
      consent_captcha_solver: null,
      consent_registry_enabled: null,
      preferences_revision: 0,
      browser_proxy_url_enc: null,
    };
    this.accounts.set(acc.id, acc);
    this.accountsByEmail.set(email.toLowerCase(), acc.id);
    return { ...acc };
  }

  async findAccountByEmail(email: string): Promise<AccountRecord | null> {
    const id = this.accountsByEmail.get(email.toLowerCase());
    if (id === undefined) return null;
    const acc = this.accounts.get(id);
    return acc === undefined ? null : { ...acc };
  }

  async findAccountById(id: string): Promise<AccountRecord | null> {
    const acc = this.accounts.get(id);
    return acc === undefined ? null : { ...acc };
  }

  async findAccountByStripeCustomerId(customerId: string): Promise<AccountRecord | null> {
    for (const acc of this.accounts.values()) {
      if (acc.stripe_customer_id === customerId) return { ...acc };
    }
    return null;
  }

  async setSubscription(accountId: string, patch: SubscriptionPatch): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc === undefined) return;
    acc.subscription_status = patch.subscription_status;
    if (patch.stripe_customer_id !== undefined) acc.stripe_customer_id = patch.stripe_customer_id;
    if (patch.subscription_id !== undefined) acc.subscription_id = patch.subscription_id;
    if (patch.current_period_end !== undefined) acc.current_period_end = patch.current_period_end;
    if (patch.cancel_at !== undefined) acc.cancel_at = patch.cancel_at;
  }

  async setTelegramChatId(accountId: string, chatId: string | null): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc === undefined) return;
    acc.telegram_chat_id = chatId;
  }

  async setBrowserProxyUrlEnc(accountId: string, encryptedUrl: string | null): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc === undefined) return;
    acc.browser_proxy_url_enc = encryptedUrl;
  }

  async recordOnboardingConsent(
    accountId: string,
    patch: OnboardingConsentPatch,
    expectedRevision: number,
  ): Promise<UpdatePreferencesResult> {
    const acc = this.accounts.get(accountId);
    if (acc === undefined) {
      return {
        ok: false,
        current: { registry_enabled: false, consent_operator_inbox_otp: true, revision: 0 },
      };
    }
    const currentRevision = acc.preferences_revision ?? 0;
    const snapshot = (): AccountPreferencesSnapshot => ({
      registry_enabled: acc.consent_registry_enabled === true,
      consent_operator_inbox_otp: acc.consent_inbox_otp !== false,
      revision: acc.preferences_revision ?? 0,
    });
    if (currentRevision !== expectedRevision) {
      return { ok: false, current: snapshot() };
    }
    const prevInbox = acc.consent_inbox_otp !== false;
    const prevRegistry = acc.consent_registry_enabled === true;
    const inboxChanged =
      patch.consent_inbox_otp !== undefined && prevInbox !== patch.consent_inbox_otp;
    const registryChanged =
      patch.consent_registry_enabled !== undefined &&
      prevRegistry !== (patch.consent_registry_enabled === true);
    acc.tos_accepted_at = patch.tos_accepted_at;
    acc.tos_version = patch.tos_version;
    acc.consent_captcha_solver = patch.consent_captcha_solver;
    if (patch.consent_inbox_otp !== undefined) {
      acc.consent_inbox_otp = patch.consent_inbox_otp;
    }
    if (patch.consent_registry_enabled !== undefined) {
      acc.consent_registry_enabled = patch.consent_registry_enabled;
    }
    if (inboxChanged || registryChanged) {
      acc.preferences_revision = currentRevision + 1;
    }
    return { ok: true, preferences: snapshot() };
  }

  async updatePreferences(
    accountId: string,
    patch: { consent_registry_enabled?: boolean; consent_inbox_otp?: boolean },
    expectedRevision: number,
  ): Promise<UpdatePreferencesResult> {
    const acc = this.accounts.get(accountId);
    if (acc === undefined) {
      return {
        ok: false,
        current: { registry_enabled: false, consent_operator_inbox_otp: true, revision: 0 },
      };
    }
    const currentRevision = acc.preferences_revision ?? 0;
    const snapshot = (): AccountPreferencesSnapshot => ({
      registry_enabled: acc.consent_registry_enabled === true,
      consent_operator_inbox_otp: acc.consent_inbox_otp !== false,
      revision: acc.preferences_revision ?? 0,
    });
    if (currentRevision !== expectedRevision) {
      return { ok: false, current: snapshot() };
    }
    let changed = false;
    if (patch.consent_registry_enabled !== undefined) {
      if ((acc.consent_registry_enabled === true) !== patch.consent_registry_enabled) {
        changed = true;
      }
      acc.consent_registry_enabled = patch.consent_registry_enabled;
    }
    if (patch.consent_inbox_otp !== undefined) {
      if ((acc.consent_inbox_otp !== false) !== patch.consent_inbox_otp) {
        changed = true;
      }
      acc.consent_inbox_otp = patch.consent_inbox_otp;
    }
    if (changed) {
      acc.preferences_revision = currentRevision + 1;
    }
    return { ok: true, preferences: snapshot() };
  }

  async deleteAccount(accountId: string): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc !== undefined) {
      this.accountsByEmail.delete(acc.email.toLowerCase());
      this.accounts.delete(accountId);
    }
  }
}
