// NotifyingVaultAuditStore — the Telegram lifecycle-notification choke
// point. Load-bearing: lifecycle events push, ACCESS events never do
// (deliberate anti-spam), and a Telegram failure never surfaces to the
// vault operation that emitted the event.

import { describe, expect, it, vi } from "vitest";
import { InMemoryVaultAuditStore, VAULT_AUDIT_TYPES } from "@trusty-squire/vault";
import { InMemoryAccountStore } from "../in-memory-account-store.js";
import type { EmailForwarder } from "../email-forwarder.js";
import {
  formatVaultEventMessage,
  NotifyingVaultAuditStore,
  recordVaultAuditAfterPersist,
  type TelegramSend,
} from "../vault-notify.js";

async function setup(opts: { linked?: boolean; send?: TelegramSend } = {}) {
  const accounts = new InMemoryAccountStore();
  const account = await accounts.createAccount("notify@example.test", "Notify");
  if (opts.linked !== false) {
    await accounts.setTelegramChatId(account.id, "chat-42");
  }
  const send = vi.fn<Parameters<TelegramSend>, ReturnType<TelegramSend>>(
    opts.send ?? (async () => true),
  );
  const inner = new InMemoryVaultAuditStore();
  const sendDirect = vi.fn(async () => ({ success: true }));
  const store = new NotifyingVaultAuditStore(
    inner, accounts, send, { sendDirect } as unknown as EmailForwarder,
  );
  return { store, inner, send, sendDirect, accountId: account.id };
}

// The send is fired void'd — flush the microtask queue before asserting.
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("NotifyingVaultAuditStore", () => {
  it("records the event and pushes a terse message for a lifecycle type", async () => {
    const { store, inner, send, accountId } = await setup();
    await store.record({
      account_id: accountId,
      type: VAULT_AUDIT_TYPES.stored,
      payload: { reference: "vault://x", requester: "agent", service: "openrouter" },
    });
    await flush();
    expect(await inner.list(accountId)).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    const [chatId, text] = send.mock.calls[0]!;
    expect(chatId).toBe("chat-42");
    expect(text).toBe("🔑 Credential saved · openrouter");
  });

  it("never pushes for ACCESS events (retrieved / proxy) — deliberate anti-spam", async () => {
    const { store, send, accountId } = await setup();
    for (const type of [
      VAULT_AUDIT_TYPES.retrieved,
      VAULT_AUDIT_TYPES.proxyExecuted,
      VAULT_AUDIT_TYPES.proxyRejected,
    ]) {
      await store.record({
        account_id: accountId,
        type,
        payload: { reference: "vault://x", requester: "agent" },
      });
    }
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false])("audits grant events without Telegram or email (linked: %s)", async (linked) => {
    const { store, inner, send, sendDirect, accountId } = await setup({ linked });
    for (const type of [VAULT_AUDIT_TYPES.grantMinted, VAULT_AUDIT_TYPES.grantRevoked]) {
      await store.record({
        account_id: accountId,
        type,
        payload: { reference: "vault://x", requester: "agent", grant_id: "g_1" },
      });
    }
    await flush();
    expect((await inner.list(accountId)).map(({ type }) => type).sort()).toEqual([
      VAULT_AUDIT_TYPES.grantMinted, VAULT_AUDIT_TYPES.grantRevoked,
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(sendDirect).not.toHaveBeenCalled();
  });

  it("does not push when the account has no Telegram linked", async () => {
    const { store, send, accountId } = await setup({ linked: false });
    await store.record({
      account_id: accountId,
      type: VAULT_AUDIT_TYPES.deleted,
      payload: { reference: "vault://x", requester: "user", service: "stripe" },
    });
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [VAULT_AUDIT_TYPES.rotated, undefined, "♻️ Credential rotated"],
    [VAULT_AUDIT_TYPES.restored, undefined, "↩️ Credential restored"],
    [VAULT_AUDIT_TYPES.deleted, undefined, "🗑️ Credential deleted"],
    [VAULT_AUDIT_TYPES.deleted, "user:revoke_all", "🛑 Credential revoked (kill-switch)"],
  ])("formats %s (purpose %s) with the display subject", (type, purpose, heading) => {
    const message = formatVaultEventMessage({
      account_id: "a",
      type,
      payload: {
        reference: "vault://account/subscription/credential",
        requester: "user",
        service: "openrouter",
        label: "production",
        ...(purpose === undefined ? {} : { purpose }),
      },
    });
    expect(message).toBe(`${heading} · openrouter (production)`);
  });

  it("formats card removal with display metadata and no raw reference", () => {
    const cardMsg = formatVaultEventMessage(
      {
        account_id: "a",
        type: VAULT_AUDIT_TYPES.cardDeleted,
        payload: {
          reference: "card://card-id",
          requester: "user",
          label: "Personal",
          last4: "4242",
        },
      },
    );
    expect(cardMsg).toBe("🗑️ Card removed · Personal ··4242");
  });

  it("swallows a send failure — the audit write still succeeds", async () => {
    const { store, inner, accountId } = await setup({
      send: async () => {
        throw new Error("telegram down");
      },
    });
    await expect(
      store.record({
        account_id: accountId,
        type: VAULT_AUDIT_TYPES.rotated,
        payload: { reference: "vault://x", requester: "user", service: "resend" },
      }),
    ).resolves.toBeUndefined();
    await flush();
    expect(await inner.list(accountId)).toHaveLength(1);
  });

  it("formats card and payment messages with last4 only — no secret material", () => {
    const cardMsg = formatVaultEventMessage(
      {
        account_id: "a",
        type: VAULT_AUDIT_TYPES.cardStored,
        payload: { reference: "card://c1", requester: "user", label: "Personal", last4: "4242" },
      },
    );
    expect(cardMsg).toBe("💳 Card added · Personal ··4242");

    const payMsg = formatVaultEventMessage(
      {
        account_id: "a",
        type: VAULT_AUDIT_TYPES.paymentExecuted,
        payload: {
          reference: "pay://p1",
          requester: "agent",
          merchant: "Synthetic Books",
          amount_cents: 1234,
          currency: "USD",
          last4: "4242",
          payment_status: "approved",
        },
      },
    );
    expect(payMsg).toBe("💸 Payment approved · Synthetic Books · USD 12.34 ··4242");

    const yenPayMsg = formatVaultEventMessage(
      {
        account_id: "a",
        type: VAULT_AUDIT_TYPES.paymentExecuted,
        payload: {
          reference: "pay://p2",
          requester: "agent",
          merchant: "Japan Flower Shop",
          amount_cents: 9845,
          currency: "JPY",
          payment_status: "approved",
        },
      },
    );
    expect(yenPayMsg).toContain("JPY 9845");
    expect(yenPayMsg).not.toContain("JPY 98.45");
  });

  it.each([
    ["merchant_order_confirmed", "💸 Payment confirmed"],
    ["merchant_order_failed", "⚠️ Payment failed"],
    ["payment_place_order_attempted", "💸 Payment submitted"],
    ["payment_3ds_authenticated_pending_order", "⚠️ Payment needs check"],
    ["PAYMENT_DECLINED", "⚠️ Payment declined"],
    ["payment_rejected", "⚠️ Payment rejected"],
    ["payment_outcome_unknown", "⚠️ Payment outcome unknown"],
    ["needs check", "⚠️ Payment needs check"],
    ["manual_review_requested", "💸 Payment manual review requested"],
    [undefined, "💸 Payment executed"],
  ])("formats payment status %s for Telegram", (payment_status, display) => {
    const message = formatVaultEventMessage({
      account_id: "a",
      type: VAULT_AUDIT_TYPES.paymentExecuted,
      payload: {
        reference: "pay://p3",
        requester: "agent",
        merchant: "Synthetic Books",
        amount_cents: 1234,
        currency: "USD",
        ...(payment_status === undefined ? {} : { payment_status }),
      },
    });

    expect(message).toBe(`${display} · Synthetic Books · USD 12.34`);
  });

  it("says the total was unreadable instead of announcing a 0.00 payment", () => {
    const message = formatVaultEventMessage(
      {
        account_id: "a",
        type: VAULT_AUDIT_TYPES.paymentExecuted,
        payload: {
          reference: "pay://p5",
          requester: "agent",
          merchant: "Synthetic Books",
          amount_cents: 0,
          currency: "USD",
          item: "one hardcover — total not readable",
          payment_status: "approved",
        },
      },
    );

    expect(message).toContain("Synthetic Books · total not readable");
    expect(message).not.toContain("USD 0.00");
  });

  it("logs audit failures without rejecting a completed mutation", async () => {
    const logger = { error: vi.fn() };
    await expect(
      recordVaultAuditAfterPersist(
        {
          record: async () => {
            throw new Error("synthetic audit outage");
          },
        } as unknown as InMemoryVaultAuditStore,
        {
          account_id: "a",
          type: VAULT_AUDIT_TYPES.grantMinted,
          payload: { reference: "vault://x", requester: "agent", grant_id: "g_1" },
        },
        logger,
      ),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        marker: "vault-audit-write-failed",
        type: VAULT_AUDIT_TYPES.grantMinted,
        reference: "vault://x",
      }),
      "vault-audit-write-failed",
    );
  });

  it.each([
    [VAULT_AUDIT_TYPES.grantMinted, "🔗 Egress grant minted"],
    [VAULT_AUDIT_TYPES.grantRevoked, "⛔ Egress grant revoked"],
  ])("formats %s with service and label", (type, heading) => {
    const message = formatVaultEventMessage(
      {
        account_id: "a",
        type,
        payload: {
          reference: "vault://x",
          requester: "agent",
          service: "openrouter",
          label: "production",
          grant_id: "g_1",
        },
      },
    );
    expect(message).toBe(`${heading} · openrouter (production)`);
  });
});
