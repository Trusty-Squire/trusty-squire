"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { decryptCard, type E2EBlob } from "@trusty-squire/vault/e2e";
import { sealToRecipient } from "@trusty-squire/vault/hpke";
import { WrongAccountNotice } from "../../../components/WrongAccountNotice";
import { ApprovalFrame, ApprovalRows, useApprovalEmbed } from "../../../components/ApprovalFrame";
import { CardEntry } from "../../../components/CardEntry";
import { PasskeySetup } from "../../../components/PasskeySetup";
import { ApiError, apiGet, apiPost } from "../../../lib/api";
import { CARD_UNLOCK_FAILED, cardUnlockError, errorText } from "../../../lib/error-text";
import { navigateTo } from "../../../lib/navigation";
import { formatCardIdentity } from "../../../lib/wallet";
import {
  BIOMETRIC_CANCELLED_MESSAGE,
  DEVICE_CLAIM_FAILED_MESSAGE,
  isAmbiguousPasskeyRecovery,
  isBiometricCancelled,
  isPasskeyRecoveryRequired,
  isPaymentPasskeyUnavailable,
  isUnlinkedSigningDevice,
  pairDevice,
  PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE,
  registerEnrolledDevice,
  WRONG_ACCOUNT_DEVICE_MESSAGE,
} from "../../../lib/pairing";
import { getVouchflow } from "../../../lib/vouchflow";
import {
  hostStatus,
  isFramePasskeyFailure,
  passkeysAllowedHere,
} from "../../../lib/approval-embed";
import styles from "../../../daylight.module.css";

interface CeremonyCard {
  blob: string;
  label: string;
  last4: string | null;
}

interface CardDetails {
  brand: string | null;
  last4: string | null;
}

interface CeremonyApproval extends ApprovalDetails {
  id: string;
  status: string;
  card_ref: string | null;
  operator_pubkey: string;
  account_binding: string;
  approval_payload_sha256: string | null;
  card: CeremonyCard | null;
}

interface ApprovalDetails {
  id: string;
  status: string;
  merchant: string;
  checkout_origin: string;
  amount_cents: number;
  currency: string;
  nonce: string;
  card_ref: string | null;
  operator_pubkey: string;
  expires_at: string;
  item: string;
  reason: string;
  agent: string;
  requested_by?: string;
}

interface Approval extends ApprovalDetails {
  card: CardDetails;
}

interface StoredCard extends E2EBlob {
  prf_salt: string;
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes;
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  return fromBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

// The page's own wording: it must not match isPaymentPasskeyUnavailable, which
// would offer passkey setup to an already enrolled device.
const PASSKEY_NO_CARD_KEY =
  "Your passkey did not return the key that unlocks this card. Use the passkey you saved this card with.";

function formatAmount(amountCents: number, currency: string): string {
  try {
    const formatter = new Intl.NumberFormat(undefined, { style: "currency", currency });
    const minorDigits = formatter.resolvedOptions().maximumFractionDigits;
    return minorDigits === undefined
      ? `${amountCents} ${currency} minor units`
      : formatter.format(amountCents / 10 ** minorDigits);
  } catch {
    return `${amountCents} ${currency} minor units`;
  }
}

export default function PaymentApprovalPage() {
  const { id } = useParams<{ id: string }>();
  const [ceremony, setCeremony] = useState<CeremonyApproval | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [denying, setDenying] = useState(false);
  const [binding, setBinding] = useState(false);
  const [savedCardId, setSavedCardId] = useState<string | null>(null);
  const [savedCardMeta, setSavedCardMeta] = useState<{
    label: string;
    last4: string | null;
  } | null>(null);
  const [cardMetadataError, setCardMetadataError] = useState<string | null>(null);
  const [needsPasskeySetup, setNeedsPasskeySetup] = useState(false);
  const [offerPasskeySetup, setOfferPasskeySetup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jitOrigin, setJitOrigin] = useState<boolean | null>(null);

  const fetchCeremony = useCallback(
    () => apiGet<CeremonyApproval>(`/v1/pay/approvals/${encodeURIComponent(id)}/ceremony`),
    [id],
  );

  const applyCeremony = useCallback((current: CeremonyApproval) => {
    setJitOrigin((origin) => origin ?? current.card_ref === null);
    setCeremony(current);
    setApproval({ ...current, card: { brand: null, last4: null } });
    setCardMetadataError(null);
  }, []);

  const embedState = useApprovalEmbed(
    id,
    useCallback(async () => applyCeremony(await fetchCeremony()), [applyCeremony, fetchCeremony]),
  );
  const { embed, requireWindow, loginUrl } = embedState;
  const inSheet = embed?.mode === "sheet";

  // Adding a card or denying here needs a signed-in session, which another
  // app's sheet cannot carry; a window of our own can.
  const redirectToLogin = useCallback(() => {
    if (inSheet) {
      requireWindow();
      return;
    }
    navigateTo(loginUrl(`/vault/pay/${encodeURIComponent(id)}`));
  }, [id, inSheet, loginUrl, requireWindow]);

  useEffect(() => {
    let cancelled = false;
    void fetchCeremony()
      .then((current) => {
        if (cancelled) return;
        applyCeremony(current);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(errorText(err, "Failed to load payment approval."));
      });
    return () => {
      cancelled = true;
    };
  }, [applyCeremony, fetchCeremony]);

  const refreshCeremony = useCallback(async (): Promise<void> => {
    setCardMetadataError(null);
    try {
      applyCeremony(await fetchCeremony());
    } catch (err) {
      setCardMetadataError(errorText(err, "Failed to load the saved card details."));
    }
  }, [applyCeremony, fetchCeremony]);

  const bindCard = useCallback(
    async (cardId: string, cardMeta?: { label: string; last4: string | null }) => {
      setSavedCardId(cardId);
      if (cardMeta !== undefined) setSavedCardMeta(cardMeta);
      setBinding(true);
      setError(null);
      try {
        let bindFailure: unknown;
        try {
          const result = await apiPost<{ card_ref: string }>(
            `/v1/pay/approvals/${encodeURIComponent(id)}/bind-card`,
            { card_ref: cardId },
          );
          if (result.card_ref !== cardId) {
            throw new Error("The payment was attached to an unexpected card.");
          }
          setCeremony((current) =>
            current === null ? current : { ...current, card_ref: result.card_ref, card: null },
          );
          await refreshCeremony();
          return;
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            redirectToLogin();
            return;
          }
          bindFailure = err;
        }

        try {
          const current = await fetchCeremony();
          applyCeremony(current);
          if (current.card_ref === cardId) return;
          if (current.card_ref !== null) return;
        } catch {
          // Surface the original bind failure below; it is the actionable error.
        }
        setError(errorText(bindFailure, "Failed to attach the card."));
      } finally {
        setBinding(false);
      }
    },
    [applyCeremony, fetchCeremony, id, redirectToLogin, refreshCeremony],
  );

  const prepareApproval = useCallback(async () => {
    if (
      ceremony === null ||
      ceremony.status !== "pending" ||
      ceremony.card_ref === null ||
      ceremony.approval_payload_sha256 === null ||
      ceremony.card === null
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    let key: Uint8Array | undefined;
    let card: Record<string, unknown> | undefined;
    let cardBytes: Uint8Array | undefined;
    let failure = "Failed to check this device's passkey.";
    try {
      if (inSheet && !passkeysAllowedHere()) {
        requireWindow();
        return;
      }
      const publicKeyHash = await crypto.subtle.digest(
        "SHA-256",
        fromBase64Url(ceremony.operator_pubkey),
      );
      const recipientPubkeyHash = toBase64Url(new Uint8Array(publicKeyHash));
      const storedCard = JSON.parse(ceremony.card.blob) as StoredCard;
      // The only payment-context ceremony: it follows rendered server details
      // and binds exactly those canonical values.
      const payload = {
        account_binding: ceremony.account_binding,
        approval_id: ceremony.id,
        merchant: ceremony.merchant,
        checkout_origin: ceremony.checkout_origin,
        amount_cents: ceremony.amount_cents,
        currency: ceremony.currency,
        nonce: ceremony.nonce,
        card_ref: ceremony.card_ref,
        recipient_pubkey_hash: recipientPubkeyHash,
        item: ceremony.item,
        reason: ceremony.reason,
        agent: ceremony.agent,
      };
      failure = "Passkey signing failed.";
      const sign = await getVouchflow().signPayload({
        context: "purchase",
        payload,
        minConfidence: "low",
        prfSalt: fromBase64(storedCard.prf_salt),
      });
      key = sign.prfResult;
      if (key === undefined) throw new Error(PASSKEY_NO_CARD_KEY);
      failure = CARD_UNLOCK_FAILED;
      try {
        card = await decryptCard(key, storedCard);
      } catch (decryptFailure) {
        // AES-GCM rejects a key from a different passkey with OperationError.
        throw new Error(cardUnlockError(decryptFailure));
      }
      cardBytes = new TextEncoder().encode(JSON.stringify(card));
      const aad = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sign.payload)),
      );
      failure = "Failed to seal the card for the operator.";
      const sealedCard = await sealToRecipient(ceremony.operator_pubkey, cardBytes, aad);
      failure = "Failed to submit the payment approval.";
      await apiPost(`/v1/pay/approvals/${encodeURIComponent(id)}/approve`, {
        jws: sign.assertion,
        sealed_card: sealedCard,
      });
      setSubmitted(true);
      setNeedsPasskeySetup(false);
      setOfferPasskeySetup(false);
    } catch (err) {
      if (
        inSheet &&
        (isFramePasskeyFailure(err) ||
          isPasskeyRecoveryRequired(err) ||
          isPaymentPasskeyUnavailable(err))
      ) {
        requireWindow();
        return;
      }
      if (isAmbiguousPasskeyRecovery(err)) {
        setOfferPasskeySetup(true);
        setError(PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE);
        return;
      }
      if (isPasskeyRecoveryRequired(err) || isPaymentPasskeyUnavailable(err)) {
        setNeedsPasskeySetup(true);
        setOfferPasskeySetup(false);
        return;
      }
      if (isBiometricCancelled(err)) {
        setError(BIOMETRIC_CANCELLED_MESSAGE);
        return;
      }
      setError(
        isUnlinkedSigningDevice(err) ? WRONG_ACCOUNT_DEVICE_MESSAGE : errorText(err, failure),
      );
    } finally {
      key?.fill(0);
      cardBytes?.fill(0);
      card = undefined;
      setBusy(false);
    }
  }, [ceremony, id, inSheet, requireWindow]);

  const denyApproval = useCallback(async () => {
    setDenying(true);
    setError(null);
    try {
      await apiPost(`/v1/pay/approvals/${encodeURIComponent(id)}/deny`, {});
      setCeremony((current) => (current === null ? null : { ...current, status: "denied" }));
      setApproval((current) => (current === null ? null : { ...current, status: "denied" }));
      setSubmitted(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        redirectToLogin();
        return;
      }
      setError(errorText(err, "Failed to deny payment approval."));
    } finally {
      setDenying(false);
    }
  }, [id, redirectToLogin]);

  const setUpPasskey = useCallback(async (forceNew: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await apiGet("/v1/vault/e2e");
      await pairDevice({ forceNew });
      const claimed = await registerEnrolledDevice();
      if (!claimed) {
        throw new Error(DEVICE_CLAIM_FAILED_MESSAGE);
      }
      setNeedsPasskeySetup(false);
      setOfferPasskeySetup(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        redirectToLogin();
        return;
      }
      throw err;
    } finally {
      setBusy(false);
    }
  }, [redirectToLogin]);

  const currentStatus = approval?.status ?? ceremony?.status;
  const terminalMessage =
    currentStatus === "approved"
      ? "Approved — completing checkout."
      : currentStatus === "denied"
        ? "Denied — no payment made."
        : currentStatus === "expired"
          ? "This payment approval has expired."
          : "This payment is no longer pending.";
  const isJitOrigin = jitOrigin === true;
  const jitBindingMismatch =
    isJitOrigin &&
    ceremony !== null &&
    ceremony.card_ref !== null &&
    (savedCardId === null || ceremony.card_ref !== savedCardId);
  const jitReviewBlocked =
    isJitOrigin && (jitBindingMismatch || ceremony?.card === null || cardMetadataError !== null);
  const needsCard = ceremony?.status === "pending" && ceremony.card_ref === null;
  // operate_drive marks an unreadable checkout total on the item
  // (apps/mcp/src/bot/checkout-total.ts); the human must never be shown $0.00
  // for an amount nobody could read.
  const amountLabel =
    approval === null
      ? ""
      : approval.amount_cents === 0 && approval.item.includes("total not readable")
        ? "total not readable"
        : formatAmount(approval.amount_cents, approval.currency);
  const boundCard =
    ceremony?.card_ref == null
      ? null
      : (ceremony.card ?? (ceremony.card_ref === savedCardId ? savedCardMeta : null));
  const cardLine = boundCard !== null
    ? formatCardIdentity(boundCard)
    : ceremony?.card_ref == null
      ? "Card entered at checkout"
      : "Saved card";

  const pageStatus = submitted ? "submitted" : currentStatus;

  return (
    <ApprovalFrame
      state={embedState}
      approvalId={id}
      status={pageStatus === undefined ? null : hostStatus("payment", pageStatus)}
    >
      <div className={styles.approvalHead}>
        <h1 className={styles.approvalTitle}>{needsCard ? "Add a card to pay" : "Approve payment"}</h1>
        <p className={styles.approvalSub}>
          {needsCard
            ? "Sign in to add a payment card, then confirm with your passkey."
            : "Confirm with your passkey to pay once on this checkout."}
        </p>
      </div>

      {error === WRONG_ACCOUNT_DEVICE_MESSAGE ? (
        <WrongAccountNotice approvalPath={`/vault/pay/${encodeURIComponent(id)}`} />
      ) : error !== null ? (
        <div className={`app-banner err ${styles.banner} ${styles.bannerErr}`} role="alert">
          {error}
        </div>
      ) : null}
      {ceremony === null && error === null && <p className={styles.approvalSub}>Loading…</p>}
      {submitted && (
        <div className={`${styles.banner} ${styles.bannerOk}`} role="status">
          Approved — completing checkout.
        </div>
      )}
      {!submitted && ceremony !== null && currentStatus !== "pending" && (
        <div
          className={`${styles.banner}${currentStatus === "approved" ? ` ${styles.bannerOk}` : ""}`}
          role="status"
        >
          {terminalMessage}
        </div>
      )}

      {!submitted && needsCard && (
        <section className={styles.approvalCard} aria-labelledby="add-card-heading">
          <h2 className={styles.sectionHeading} id="add-card-heading">
            Card
          </h2>
          {binding ? (
            <p className={styles.approvalSub}>Attaching card…</p>
          ) : savedCardId !== null ? (
            <div>
              <p className={styles.approvalSub}>
                Your card is saved, but it still needs to be attached.
              </p>
              <div className={styles.actions}>
                <button
                  className={`${styles.btn} ${styles.btnPay}`}
                  type="button"
                  onClick={() => void bindCard(savedCardId)}
                >
                  Retry attaching card
                </button>
              </div>
            </div>
          ) : (
            <CardEntry
              onSaved={({ id: cardId, label, last4 }) => void bindCard(cardId, { label, last4 })}
            />
          )}
        </section>
      )}

      {!submitted && approval?.status === "pending" && (
        <section className={styles.approvalCard} aria-labelledby="payment-merchant">
          <div className={styles.approvalCardHead}>
            <h2 className={styles.approvalTarget} id="payment-merchant">
              {amountLabel} to {approval.merchant}
            </h2>
            <span className={`${styles.tag} ${styles.tagPay}`}>Payment</span>
          </div>
          <ApprovalRows
            rows={[
              {
                label: "Site",
                value: approval.checkout_origin.replace(/^https:\/\//, ""),
                mono: true,
              },
              { label: "Card", value: cardLine },
              { label: "Item", value: approval.item || "—" },
              { label: "Requested by", value: approval.requested_by ?? approval.agent },
              { label: "Reason", value: approval.reason || "—" },
            ]}
          />
          {!needsCard && jitReviewBlocked && (
            <div className={`app-banner err ${styles.banner} ${styles.bannerErr}`} role="alert">
              {jitBindingMismatch
                ? "This payment was attached to a different card than the one you added."
                : (cardMetadataError ?? "We couldn't load the saved card for this payment.")}
              {!jitBindingMismatch && (
                <button
                  className={`linkbtn ${styles.bannerInlineAction}`}
                  type="button"
                  onClick={() => void refreshCeremony()}
                >
                  Retry
                </button>
              )}
            </div>
          )}
          <div className={styles.actions}>
            {needsCard || jitReviewBlocked ? null : needsPasskeySetup ? (
              <PasskeySetup onSetup={setUpPasskey} busy={busy || denying} cardName={cardLine} />
            ) : (
              <>
                <button
                  className={`${styles.btn} ${styles.btnPay}`}
                  type="button"
                  onClick={() => void prepareApproval()}
                  disabled={busy || denying}
                >
                  {busy ? "Approving…" : "Approve payment"}
                </button>
                {offerPasskeySetup && (
                  <PasskeySetup
                    onSetup={setUpPasskey}
                    busy={busy || denying}
                    cardName={cardLine}
                    variant="secondary"
                  />
                )}
              </>
            )}
            <button
              className={`${styles.btn} ${styles.btnDangerOutline}`}
              type="button"
              onClick={() => void denyApproval()}
              disabled={busy || denying}
            >
              {denying ? "Denying…" : "Deny"}
            </button>
          </div>
        </section>
      )}
    </ApprovalFrame>
  );
}
