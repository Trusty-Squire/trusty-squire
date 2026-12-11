import { cardName, credentialFields, credentialMetadataDiff, credentialName, requesterName } from "./approval-display.js";
// One normalized description of a pending risky action, shared by every
// approval kind (payment, credential fetch, credential mutation, card
// mutation). A host app draws its in-conversation approval card from this
// object alone, and the decision webhook carries the same object.
//
// It is DISPLAY data. Nothing here may carry a secret value, card data, a
// signed mandate, a sealed card, a nonce, or an account binding: the app that
// draws the card is exactly the party the vault keeps out. The builders below
// copy named display fields one by one and never spread a record, so a column
// added to a store later cannot leak through this object by accident.

import type { ApiDeps } from "./deps.js";
import { approvalPageUrl } from "./approval-ceremony.js";
import { approvalAmountLabel } from "./money.js";
import type { CredentialFetchApprovalRecord } from "./credential-fetch-approval-store.js";
import type { CredentialMutationApprovalRecord } from "./credential-mutation-approval-store.js";
import type { CardMutationApprovalRecord } from "./card-mutation-approval-store.js";
import type { PendingPaymentApprovalRecord } from "./in-memory-payment-approval-store.js";

export type ApprovalKind =
  | "payment"
  | "credential_fetch"
  | "credential_mutation"
  | "card_mutation";

export type ApprovalAction = "pay" | "reveal" | "edit" | "delete" | "edit_card" | "delete_card";

// "approved" is never "done": a payment moves on through processing to
// completed or failed. Mutations apply in the same step that accepts the
// signature, so they go straight from pending to completed.
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "processing"
  | "completed"
  | "failed"
  | "denied"
  | "expired";

const TERMINAL: ReadonlySet<ApprovalStatus> = new Set([
  "completed",
  "failed",
  "denied",
  "expired",
]);

export function isTerminalApprovalStatus(status: ApprovalStatus): boolean {
  return TERMINAL.has(status);
}

export interface ApprovalDetail {
  label: string;
  value: string;
}

export interface ApprovalCard {
  id: string;
  kind: ApprovalKind;
  action: ApprovalAction;
  title: string;
  details: ApprovalDetail[];
  status: ApprovalStatus;
  requested_by: string;
  reason: string | null;
  created_at: string;
  expires_at: string;
  approve_url: string;
}

/** The payment card shown on the approval: label and last four digits only. */
export interface PaymentCardDisplay {
  label: string;
  brand: string | null;
  last4: string | null;
}

/** What the payment ledger says about the checkout the approval released. */
export type PaymentOutcome = "completed" | "failed" | null;

/** Ledger statuses that settle a released payment: the merchant confirmed or refused it. */
export const PAYMENT_OUTCOME_STATUSES: ReadonlySet<string> = new Set([
  "merchant_order_confirmed",
  "merchant_order_failed",
]);

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function paymentApprovalStatus(
  record: PendingPaymentApprovalRecord,
  outcome: PaymentOutcome,
  now: Date,
): ApprovalStatus {
  if (record.status === "denied") return "denied";
  // The broker or app confirmed the released card: the checkout is under way
  // until the ledger records the merchant's confirmation or failure.
  if (record.status === "approved") return outcome ?? "processing";
  const signed = record.submissionPhase !== null;
  if (record.status === "expired" || record.expiresAt <= now) {
    // A signed approval whose checkout never confirmed in time did not pay.
    return signed ? "failed" : "expired";
  }
  if (record.submissionPhase === "delivered" || record.submissionPhase === "confirmed") {
    return "processing";
  }
  return signed ? "approved" : "pending";
}

export function paymentApprovalCard(
  record: PendingPaymentApprovalRecord,
  card: PaymentCardDisplay | null,
  outcome: PaymentOutcome,
  now: Date,
): ApprovalCard {
  const amount = approvalAmountLabel(record.amountCents, record.currency, record.item);
  const requester = requesterName(record.agent);
  const details: ApprovalDetail[] = [
    { label: "Amount", value: amount },
    { label: "Merchant", value: hostOf(record.checkoutOrigin) },
    {
      label: "Card",
      value:
        card !== null
          ? cardName(card)
          : record.cardRef === null
            ? "Card entered at checkout"
            : "Saved card",
    },
    { label: "Item", value: record.item },
    { label: "Requested by", value: requester },
  ];
  return {
    id: record.id,
    kind: "payment",
    action: "pay",
    title: `Pay ${amount} to ${record.merchant}`,
    details,
    status: paymentApprovalStatus(record, outcome, now),
    requested_by: requester,
    reason: record.reason.length > 0 ? record.reason : null,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString(),
    approve_url: approvalPageUrl("pay", record.id),
  };
}

export function credentialFetchApprovalStatus(
  record: CredentialFetchApprovalRecord,
  now: Date,
): ApprovalStatus {
  switch (record.status) {
    case "consumed":
      return "completed";
    case "denied":
      return "denied";
    case "failed":
      return record.failureCode === "expired" ? "expired" : "failed";
    case "approved":
      return record.expiresAt <= now ? "expired" : "approved";
    case "pending":
      return record.expiresAt <= now ? "expired" : "pending";
  }
}

export function credentialFetchApprovalCard(
  record: CredentialFetchApprovalRecord,
  now: Date,
): ApprovalCard {
  const name = credentialName(record.credentialService, record.credentialLabel);
  const fields = credentialFields(record.field, record.fieldNames);
  const count = record.field === null ? record.fieldNames.length : 1;
  const requester = requesterName(record.agent, record.requesterKind);
  return {
    id: record.id,
    kind: "credential_fetch",
    action: "reveal",
    title: `Reveal secret: ${name}`,
    details: [
      { label: "Secret", value: name },
      ...(fields.length > 0 ? [{ label: "Fields", value: fields.join(", ") }] : []),
      {
        label: "Effect",
        value: count > 1
          ? "The raw values go to the agent once and enter its chat."
          : "The raw value goes to the agent once and enters its chat.",
      },
      { label: "Requested by", value: requester },
    ],
    status: credentialFetchApprovalStatus(record, now),
    requested_by: requester,
    reason: record.reason,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString(),
    approve_url: approvalPageUrl("fetch", record.id),
  };
}

function mutationStatus(
  status: "pending" | "approved" | "failed" | "denied",
  failureCode: string | null,
  expiresAt: Date,
  now: Date,
): ApprovalStatus {
  if (status === "approved") return "completed";
  if (status === "denied") return "denied";
  if (status === "failed") return failureCode === "expired" ? "expired" : "failed";
  return expiresAt <= now ? "expired" : "pending";
}

export function credentialMutationApprovalCard(
  record: CredentialMutationApprovalRecord,
  now: Date,
): ApprovalCard {
  const name = credentialName(record.credentialService, record.credentialLabel);
  const requester = requesterName(record.agent, record.requesterKind);
  const details: ApprovalDetail[] = [{ label: "Credential", value: name }];
  const after = record.after;
  if (record.operation === "delete") {
    details.push({ label: "Effect", value: "Removes this credential from agent use." });
  } else if (after !== null) {
    details.push(...credentialMetadataDiff(record.before, after));
  }
  details.push({ label: "Requested by", value: requester });
  return {
    id: record.id,
    kind: "credential_mutation",
    action: record.operation,
    title: `${record.operation === "delete" ? "Delete" : "Edit"} credential: ${name}`,
    details,
    status: mutationStatus(record.status, record.failureCode, record.expiresAt, now),
    requested_by: requester,
    reason: null,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString(),
    approve_url: approvalPageUrl("mutate", record.id),
  };
}

export function cardMutationApprovalCard(
  record: CardMutationApprovalRecord,
  now: Date,
): ApprovalCard {
  const name = cardName(record.before);
  const isDelete = record.operation === "delete_card";
  const requester = requesterName(record.agent, record.requesterKind);
  return {
    id: record.id,
    kind: "card_mutation",
    action: record.operation,
    title: isDelete ? `Delete card: ${name}` : `Edit card: ${name}`,
    details: [
      { label: "Card", value: name },
      {
        label: "Effect",
        value: isDelete
          ? "Permanently removes this saved card from your vault."
          : "Decrypt and re-encrypt this card locally with your passkey.",
      },
      { label: "Requested by", value: requester },
    ],
    status: mutationStatus(record.status, record.failureCode, record.expiresAt, now),
    requested_by: requester,
    reason: null,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString(),
    approve_url: approvalPageUrl("mutate-card", record.id),
  };
}

type CardDeps = Pick<
  ApiDeps,
  | "pendingPaymentApprovalStore"
  | "credentialFetchApprovalStore"
  | "credentialMutationApprovalStore"
  | "cardMutationApprovalStore"
  | "e2eCredentialStore"
  | "paymentAuditStore"
>;

async function paymentCardDisplay(
  deps: CardDeps,
  record: PendingPaymentApprovalRecord,
): Promise<PaymentCardDisplay | null> {
  if (record.cardRef === null) return null;
  try {
    const card = await deps.e2eCredentialStore.getByIdForAccount(record.cardRef, record.accountId);
    return card === null ? null : { label: card.label, brand: card.brand, last4: card.last4 };
  } catch {
    // Display metadata is best-effort; the card still renders as "Saved card".
    return null;
  }
}

async function paymentOutcome(
  deps: CardDeps,
  record: PendingPaymentApprovalRecord,
): Promise<PaymentOutcome> {
  if (record.status !== "approved") return null;
  const audit = await deps.paymentAuditStore.findLatestForApproval(record.accountId, record.id);
  if (audit?.status === "merchant_order_confirmed") return "completed";
  return audit?.status === "merchant_order_failed" ? "failed" : null;
}

/**
 * The approval card for `id` in `accountId`, whichever kind it is. Ids are
 * ULIDs minted per store, so at most one store holds a given id. `kind`
 * narrows the lookup to one store when the caller already knows it.
 */
export async function readApprovalCard(
  deps: CardDeps,
  accountId: string,
  id: string,
  now: Date,
  kind?: ApprovalKind,
): Promise<ApprovalCard | null> {
  if (kind === undefined || kind === "payment") {
    const record = await deps.pendingPaymentApprovalStore.getByIdForAccount(id, accountId);
    if (record !== null) {
      const [card, outcome] = await Promise.all([
        paymentCardDisplay(deps, record),
        paymentOutcome(deps, record),
      ]);
      return paymentApprovalCard(record, card, outcome, now);
    }
  }
  if (kind === undefined || kind === "credential_fetch") {
    const record = await deps.credentialFetchApprovalStore.getByIdForAccount(id, accountId);
    if (record !== null) return credentialFetchApprovalCard(record, now);
  }
  if (kind === undefined || kind === "credential_mutation") {
    const record = await deps.credentialMutationApprovalStore.getByIdForAccount(id, accountId);
    if (record !== null) return credentialMutationApprovalCard(record, now);
  }
  if (kind === undefined || kind === "card_mutation") {
    const record = await deps.cardMutationApprovalStore.getByIdForAccount(id, accountId);
    if (record !== null) return cardMutationApprovalCard(record, now);
  }
  return null;
}
