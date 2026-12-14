"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { decryptCard, encryptCard, type E2EBlob } from "@trusty-squire/vault/e2e";
import { WrongAccountNotice } from "../../../components/WrongAccountNotice";
import { ApprovalFrame, ApprovalRows, useApprovalEmbed } from "../../../components/ApprovalFrame";
import { PasskeySetup } from "../../../components/PasskeySetup";
import { ApiError, apiGet, apiPost } from "../../../lib/api";
import { cardUnlockError, errorText } from "../../../lib/error-text";
import { navigateTo } from "../../../lib/navigation";
import {
  BIOMETRIC_CANCELLED_MESSAGE,
  DEVICE_CLAIM_FAILED_MESSAGE,
  DEVICE_ENROLLMENT_REQUIRED_MESSAGE,
  getPairingState,
  isAmbiguousPasskeyRecovery,
  isBiometricCancelled,
  isDeviceEnrollmentRequired,
  isPasskeyRecoveryRequired,
  isPaymentPasskeyUnavailable,
  isUnlinkedSigningDevice,
  pairDevice,
  PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE,
  registerEnrolledDevice,
  WRONG_ACCOUNT_DEVICE_MESSAGE,
} from "../../../lib/pairing";
import { evaluatePrf } from "../../../lib/passkey";
import { getVouchflow } from "../../../lib/vouchflow";
import { hostStatus, isFramePasskeyFailure, passkeysAllowedHere } from "../../../lib/approval-embed";
import { CARD_TRUST_COPY, cardLast4, detectCardBrand, formatCardIdentity } from "../../../lib/wallet";
import styles from "../../../daylight.module.css";

// edit_payment_card's human half. The ceremony endpoint hands this page the
// card's sealed blob; the card is decrypted HERE (passkey PRF), edited HERE,
// and re-encrypted HERE with the same key before anything is submitted. The
// server receives only the new opaque blob plus display metadata — the card
// values never leave this browser unencrypted, and the agent never sees them.

// The stored blob shape (CardEntry writes it): the E2E ciphertext plus the
// PRF salt the passkey ceremony needs to re-derive the decryption key.
interface StoredCard extends E2EBlob {
  prf_salt: string;
}

interface CardMetadata {
  label: string;
  brand: string | null;
  last4: string | null;
}

interface CardMutationCeremony {
  approval_id: string;
  status: "pending" | "approved" | "failed" | "denied" | "expired";
  operation: "edit_card" | "delete_card";
  card: { id: string; label: string; brand: string | null; last4: string | null };
  requested_by?: string;
  before: CardMetadata;
  after: CardMetadata | null;
  expires_at: string;
  blob: string | null;
  payload: unknown;
  payload_sha256: string;
}

// What the decrypted blob contains. The CVV is prefilled into the edit form
// so a re-encrypt keeps it valid, but it is never shown as plain text beyond
// the field itself (same boundary as CardDetails).
interface DecryptedCard {
  pan: string;
  exp_month: string;
  exp_year: string;
  name: string;
  cvv: string;
  billing: Record<string, string>;
}

// Mobile numeric keypads have no `/` key (inputMode="numeric"), so the
// Expiration field must build MM/YY from digits alone (same as CardEntry).
function formatExpiry(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 4);
  return digits.length > 2 ? `${digits.slice(0, 2)}/${digits.slice(2)}` : digits;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function billingObject(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

export default function CardMutationApprovalPage() {
  const { id } = useParams<{ id: string }>();
  const [ceremony, setCeremony] = useState<CardMutationCeremony | null>(null);
  const [decrypted, setDecrypted] = useState<DecryptedCard | null>(null);
  const [busy, setBusy] = useState(false);
  const [denying, setDenying] = useState(false);
  const [needsPasskeySetup, setNeedsPasskeySetup] = useState(false);
  const [offerPasskeySetup, setOfferPasskeySetup] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit-form state. Prefilled from the decrypted card.
  const [label, setLabel] = useState("");
  const [pan, setPan] = useState("");
  const [expiry, setExpiry] = useState("");
  const [name, setName] = useState("");
  const [cvv, setCvv] = useState("");
  const [line1, setLine1] = useState("");
  const [line2, setLine2] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [country, setCountry] = useState("");

  const fetchCeremony = useCallback(
    () =>
      apiGet<CardMutationCeremony>(
        `/v1/vault/card-mutation-approvals/${encodeURIComponent(id)}/ceremony`,
      ),
    [id],
  );
  const embedState = useApprovalEmbed(
    id,
    useCallback(async () => setCeremony(await fetchCeremony()), [fetchCeremony]),
  );
  const { embed, requireWindow, loginUrl } = embedState;
  const inSheet = embed?.mode === "sheet";

  // Card edits need a signed-in session, which another app's sheet cannot
  // carry; a window of our own can.
  const redirectToLogin = useCallback(() => {
    if (inSheet) {
      requireWindow();
      return;
    }
    navigateTo(loginUrl(`/vault/mutate-card/${encodeURIComponent(id)}`));
  }, [id, inSheet, loginUrl, requireWindow]);

  // Attempt an automatic first-time claim when already signed in so a legacy
  // browser works on the first click, without silently re-enrolling a browser
  // that was explicitly removed from Settings.
  type MountClaimOutcome = "claimed" | "unclaimed" | "enrollment_required" | "unauthorized";
  const claimPromiseRef = useRef<Promise<MountClaimOutcome> | null>(null);
  const claimOutcomeRef = useRef<MountClaimOutcome>("unclaimed");
  useEffect(() => {
    const promise: Promise<MountClaimOutcome> = registerEnrolledDevice({ auto: true }).then(
      (claimed) => {
        const outcome: MountClaimOutcome = claimed ? "claimed" : "unclaimed";
        claimOutcomeRef.current = outcome;
        return outcome;
      },
      (caught) => {
        if (isDeviceEnrollmentRequired(caught)) {
          claimOutcomeRef.current = "enrollment_required";
          return "enrollment_required";
        }
        if (caught instanceof ApiError && caught.status === 401) {
          claimOutcomeRef.current = "unauthorized";
          return "unauthorized";
        }
        claimOutcomeRef.current = "unclaimed";
        return "unclaimed";
      },
    );
    claimPromiseRef.current = promise;
  }, []);

  const resolveClaimState = useCallback(async (): Promise<MountClaimOutcome> => {
    if (claimOutcomeRef.current === "claimed") return "claimed";
    if (claimPromiseRef.current !== null) {
      const outcome = await claimPromiseRef.current;
      claimOutcomeRef.current = outcome;
      return outcome;
    }
    return claimOutcomeRef.current;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchCeremony()
      .then((value) => {
        if (!cancelled) setCeremony(value);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        if (caught instanceof ApiError && caught.status === 401) {
          redirectToLogin();
          return;
        }
        setError(errorText(caught, "Failed to load approval."));
      });
    return () => {
      cancelled = true;
    };
  }, [fetchCeremony, redirectToLogin]);

  // Decrypt into the edit form. This is the same passkey PRF ceremony the
  // wallet's reveal uses — the only way the PAN can exist outside the blob.
  const startEditing = useCallback(async () => {
    if (
      ceremony === null ||
      ceremony.status !== "pending" ||
      ceremony.operation !== "edit_card" ||
      ceremony.blob === null
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const claimState = await resolveClaimState();
      if (inSheet && !passkeysAllowedHere()) {
        requireWindow();
        return;
      }
      if (claimState === "unauthorized") {
        redirectToLogin();
        return;
      }
      if (claimState === "enrollment_required") {
        if (inSheet) {
          requireWindow();
        } else {
          setNeedsPasskeySetup(true);
          setOfferPasskeySetup(false);
          setError(DEVICE_ENROLLMENT_REQUIRED_MESSAGE);
        }
        return;
      }
      const stored = JSON.parse(ceremony.blob) as StoredCard;
      const salt = atob(stored.prf_salt);
      const saltBytes = new Uint8Array(salt.length);
      for (let index = 0; index < salt.length; index += 1) {
        saltBytes[index] = salt.charCodeAt(index);
      }
      const key = await evaluatePrf(saltBytes);
      try {
        let card: Record<string, unknown>;
        try {
          card = await decryptCard(key, stored);
        } catch (decryptFailure) {
          throw new Error(cardUnlockError(decryptFailure));
        }
        setDecrypted({
          pan: asString(card.pan),
          exp_month: asString(card.exp_month),
          exp_year: asString(card.exp_year),
          name: asString(card.name),
          cvv: asString(card.cvv),
          billing: billingObject(card.billing),
        });
        setLabel(ceremony.card.label);
        setPan(asString(card.pan));
        setExpiry(
          asString(card.exp_month) !== ""
            ? `${asString(card.exp_month)}/${asString(card.exp_year)}`
            : "",
        );
        setName(asString(card.name));
        setCvv(asString(card.cvv));
        const billing = billingObject(card.billing);
        setLine1(asString(billing.line1));
        setLine2(asString(billing.line2));
        setCity(asString(billing.city));
        setState(asString(billing.state));
        setPostalCode(asString(billing.postal_code));
        setCountry(asString(billing.country));
        setNeedsPasskeySetup(false);
        setOfferPasskeySetup(false);
      } finally {
        key.fill(0);
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        redirectToLogin();
        return;
      }
      if (
        inSheet &&
        (isFramePasskeyFailure(caught) ||
          isPasskeyRecoveryRequired(caught) ||
          isPaymentPasskeyUnavailable(caught))
      ) {
        requireWindow();
        return;
      }
      if (isAmbiguousPasskeyRecovery(caught)) {
        setOfferPasskeySetup(true);
        setError(PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE);
        return;
      }
      if (isPasskeyRecoveryRequired(caught) || isPaymentPasskeyUnavailable(caught)) {
        setNeedsPasskeySetup(true);
        setOfferPasskeySetup(false);
        return;
      }
      if (isBiometricCancelled(caught)) {
        const enrolled = await getPairingState().then(
          (state) => state.enrolled,
          () => false,
        );
        if (!enrolled) {
          setOfferPasskeySetup(true);
          setError(PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE);
        } else {
          setError(BIOMETRIC_CANCELLED_MESSAGE);
        }
        return;
      }
      setError(errorText(caught, "Couldn't open this card for editing."));
    } finally {
      setBusy(false);
    }
  }, [ceremony, inSheet, redirectToLogin, requireWindow, resolveClaimState]);

  // Deleting a saved card signs the server's deletion payload directly with
  // Vouchflow without decrypting or revealing any card details.
  const approveDelete = useCallback(async () => {
    if (
      ceremony === null ||
      ceremony.status !== "pending" ||
      ceremony.operation !== "delete_card"
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const claimState = await resolveClaimState();
      if (inSheet && !passkeysAllowedHere()) {
        requireWindow();
        return;
      }
      if (claimState === "unauthorized") {
        redirectToLogin();
        return;
      }
      if (claimState === "enrollment_required") {
        if (inSheet) {
          requireWindow();
        } else {
          setNeedsPasskeySetup(true);
          setOfferPasskeySetup(false);
          setError(DEVICE_ENROLLMENT_REQUIRED_MESSAGE);
        }
        return;
      }
      const signed = await getVouchflow().signPayload({
        context: "vault_credential_mutation",
        payload: ceremony.payload,
        minConfidence: "low",
      });
      await apiPost(
        `/v1/vault/card-mutation-approvals/${encodeURIComponent(ceremony.approval_id)}/approve`,
        { jws: signed.assertion },
      );
      setCeremony(await fetchCeremony());
      setNeedsPasskeySetup(false);
      setOfferPasskeySetup(false);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        redirectToLogin();
        return;
      }
      if (
        inSheet &&
        (isFramePasskeyFailure(caught) ||
          isPasskeyRecoveryRequired(caught) ||
          isPaymentPasskeyUnavailable(caught))
      ) {
        requireWindow();
        return;
      }
      if (isAmbiguousPasskeyRecovery(caught)) {
        setOfferPasskeySetup(true);
        setError(PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE);
        return;
      }
      if (isPasskeyRecoveryRequired(caught) || isPaymentPasskeyUnavailable(caught)) {
        setNeedsPasskeySetup(true);
        setOfferPasskeySetup(false);
        return;
      }
      if (isBiometricCancelled(caught)) {
        setError(BIOMETRIC_CANCELLED_MESSAGE);
        return;
      }
      setError(
        isUnlinkedSigningDevice(caught)
          ? WRONG_ACCOUNT_DEVICE_MESSAGE
          : errorText(caught, "Approval failed."),
      );
    } finally {
      setBusy(false);
    }
  }, [ceremony, fetchCeremony, inSheet, redirectToLogin, requireWindow, resolveClaimState]);

  const deny = useCallback(async () => {
    setDenying(true);
    setError(null);
    try {
      await apiPost(`/v1/approvals/${encodeURIComponent(id)}/deny`, {});
      setDecrypted(null);
      setCeremony((current) => current === null ? null : { ...current, status: "denied" });
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        redirectToLogin();
        return;
      }
      setError(errorText(caught, "Failed to deny approval."));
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
        claimOutcomeRef.current = "unclaimed";
        claimPromiseRef.current = Promise.resolve("unclaimed");
        throw new Error(DEVICE_CLAIM_FAILED_MESSAGE);
      }
      claimOutcomeRef.current = "claimed";
      claimPromiseRef.current = Promise.resolve("claimed");
      setNeedsPasskeySetup(false);
      setOfferPasskeySetup(false);
      if (decrypted === null) {
        if (ceremony?.operation === "delete_card") {
          await approveDelete();
        } else {
          await startEditing();
        }
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        redirectToLogin();
        return;
      }
      throw caught;
    } finally {
      setBusy(false);
    }
  }, [approveDelete, ceremony, decrypted, redirectToLogin, startEditing]);

  // Re-encrypt with the SAME key the card was opened with, then sign the
  // ceremony payload with the edited card swapped in as `mutation.after`.
  const saveEdits = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (
        ceremony === null ||
        decrypted === null ||
        ceremony.status !== "pending" ||
        ceremony.blob === null
      ) {
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const expiryMatch = expiry.match(/^(\d{2})\s*\/\s*(\d{2})$/);
        if (expiryMatch === null) {
          throw new Error("Expiration must use MM/YY.");
        }
        const expMonth = expiryMatch[1]!;
        const expYear = expiryMatch[2]!;
        const month = Number(expMonth);
        const fullYear = 2000 + Number(expYear);
        const now = new Date();
        if (
          month < 1 ||
          month > 12 ||
          fullYear < now.getFullYear() ||
          (fullYear === now.getFullYear() && month < now.getMonth() + 1)
        ) {
          throw new Error("Expiration must be a valid future month.");
        }
        const card = {
          pan,
          exp_month: expMonth,
          exp_year: expYear,
          name,
          cvv,
          billing: { line1, line2, city, state, postal_code: postalCode, country },
        };
        const stored = JSON.parse(ceremony.blob) as StoredCard;
        const salt = atob(stored.prf_salt);
        const saltBytes = new Uint8Array(salt.length);
        for (let index = 0; index < salt.length; index += 1) {
          saltBytes[index] = salt.charCodeAt(index);
        }
        const claimState = await resolveClaimState();
        if (inSheet && !passkeysAllowedHere()) {
          requireWindow();
          return;
        }
        if (claimState === "unauthorized") {
          redirectToLogin();
          return;
        }
        if (claimState === "enrollment_required") {
          if (inSheet) {
            requireWindow();
          } else {
            setNeedsPasskeySetup(true);
            setOfferPasskeySetup(false);
            setError(DEVICE_ENROLLMENT_REQUIRED_MESSAGE);
          }
          return;
        }
        const key = await evaluatePrf(saltBytes);
        try {
          const encrypted = await encryptCard(key, card);
          const blob = JSON.stringify({ ...encrypted, prf_salt: stored.prf_salt });
          // Display-only metadata derived from the PAN in this browser —
          // outside the sealed blob the server sees brand + last4 only.
          const brand = detectCardBrand(pan);
          const last4 = cardLast4(pan);
          const base = ceremony.payload as {
            mutation?: Record<string, unknown>;
          };
          const payload = {
            ...base,
            mutation: {
              ...base.mutation,
              // The server re-derives `after` with brand/last4 ALWAYS
              // present (null when undetectable), so sign exactly that.
              after: { label, blob, brand, last4 },
            },
          };
          const signed = await getVouchflow().signPayload({
            context: "vault_credential_mutation",
            payload,
            minConfidence: "low",
          });
          await apiPost(
            `/v1/vault/card-mutation-approvals/${encodeURIComponent(ceremony.approval_id)}/approve`,
            {
              jws: signed.assertion,
              blob,
              label,
              ...(brand !== null ? { brand } : {}),
              ...(last4 !== null ? { last4 } : {}),
            },
          );
          setCeremony(await fetchCeremony());
          setDecrypted(null);
          setNeedsPasskeySetup(false);
          setOfferPasskeySetup(false);
        } finally {
          key.fill(0);
        }
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          redirectToLogin();
          return;
        }
        if (
          inSheet &&
          (isFramePasskeyFailure(caught) ||
            isPasskeyRecoveryRequired(caught) ||
            isPaymentPasskeyUnavailable(caught))
        ) {
          requireWindow();
          return;
        }
        if (isAmbiguousPasskeyRecovery(caught)) {
          setOfferPasskeySetup(true);
          setError(PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE);
          return;
        }
        if (isPasskeyRecoveryRequired(caught) || isPaymentPasskeyUnavailable(caught)) {
          setNeedsPasskeySetup(true);
          setOfferPasskeySetup(false);
          return;
        }
        if (isBiometricCancelled(caught)) {
          setError(BIOMETRIC_CANCELLED_MESSAGE);
          return;
        }
        setError(
          isUnlinkedSigningDevice(caught)
            ? WRONG_ACCOUNT_DEVICE_MESSAGE
            : errorText(caught, "Approval failed."),
        );
      } finally {
        setBusy(false);
      }
    },
    [ceremony, city, country, cvv, decrypted, expiry, fetchCeremony, inSheet, label, line1, line2, name, pan, postalCode, redirectToLogin, requireWindow, resolveClaimState, state],
  );

  const isDelete = ceremony?.operation === "delete_card";
  const terminal =
    ceremony?.status === "approved"
      ? isDelete
        ? "Approved — card removed. You can return to your agent."
        : "Approved — card updated. You can return to your agent."
      : ceremony?.status === "denied"
        ? "Denied — no change made."
        : ceremony?.status === "expired"
          ? isDelete
            ? "This card deletion approval has expired."
            : "This card edit approval has expired."
          : ceremony?.status === "failed"
            ? "The vault could not change this card."
            : null;

  return (
    <ApprovalFrame
      state={embedState}
      approvalId={id}
      status={ceremony === null ? null : hostStatus("card_mutation", ceremony.status)}
    >
      <div className={styles.approvalHead}>
        <h1 className={styles.approvalTitle}>
          {isDelete ? "Approve card delete" : "Approve card edit"}
        </h1>
        <p className={styles.approvalSub}>
          {isDelete
            ? "Permanently removes this saved card from your vault."
            : "Decrypt and re-encrypt this card locally with your passkey."}
        </p>
      </div>

      {error === WRONG_ACCOUNT_DEVICE_MESSAGE ? (
        <WrongAccountNotice approvalPath={`/vault/mutate-card/${encodeURIComponent(id)}`} />
      ) : error !== null ? (
        <div className={`${styles.banner} ${styles.bannerErr}`} role="alert">
          {error}
        </div>
      ) : null}
      {ceremony === null && error === null && <p className={styles.approvalSub}>Loading…</p>}
      {terminal !== null && (
        <div
          className={`${styles.banner}${ceremony?.status === "approved" ? ` ${styles.bannerOk}` : ""}`}
          role="status"
        >
          {terminal}
        </div>
      )}

      {ceremony !== null && (
        <section className={styles.approvalCard} aria-labelledby="card-target">
          <div className={styles.approvalCardHead}>
            <h2 className={styles.approvalTarget} id="card-target">
              {formatCardIdentity(ceremony.card)}
            </h2>
            <span className={`${styles.tag} ${isDelete ? styles.tagDanger : styles.tagPay}`}>
              {isDelete ? "Delete card" : "Edit card"}
            </span>
          </div>
          <ApprovalRows
            rows={[
              {
                label: "Card",
                value: formatCardIdentity({
                  label: ceremony.card.brand ?? "Saved card",
                  last4: ceremony.card.last4,
                }),
              },
              ...(ceremony.requested_by ? [{ label: "Requested by", value: ceremony.requested_by }] : []),
            ]}
          />

          {ceremony.status === "pending" && decrypted === null && (
            <div className={styles.actions}>
              {needsPasskeySetup ? (
                <PasskeySetup
                  onSetup={setUpPasskey}
                  busy={busy || denying}
                  cardName={ceremony.card.label}
                />
              ) : (
                <>
                  {isDelete ? (
                    <button
                      className={`${styles.btn} ${styles.btnDangerSolid}`}
                      type="button"
                      onClick={() => void approveDelete()}
                      disabled={busy || denying}
                    >
                      {busy ? "Deleting…" : "Approve delete"}
                    </button>
                  ) : (
                    <button
                      className={`${styles.btn} ${styles.btnPay}`}
                      type="button"
                      onClick={() => void startEditing()}
                      disabled={busy || denying}
                    >
                      {busy ? "Opening…" : "Unlock & edit"}
                    </button>
                  )}
                  {offerPasskeySetup && (
                    <PasskeySetup
                      onSetup={setUpPasskey}
                      busy={busy || denying}
                      cardName={ceremony.card.label}
                      variant="secondary"
                    />
                  )}
                </>
              )}
              <button
                className={`${styles.btn} ${styles.btnDangerOutline}`}
                type="button"
                onClick={() => void deny()}
                disabled={busy || denying}
              >
                {denying ? "Denying…" : "Deny"}
              </button>
            </div>
          )}

          {ceremony.status === "pending" && decrypted !== null && (
            <form className="form cred-form" onSubmit={saveEdits} autoComplete="off">
              <div className="field">
                <label htmlFor="card-label">Label</label>
                <input
                  id="card-label"
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="card-pan">Card number</label>
                <input
                  id="card-pan"
                  className="mono"
                  value={pan}
                  onChange={(event) => setPan(event.target.value)}
                  inputMode="numeric"
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="card-expiry">Expiration</label>
                <input
                  id="card-expiry"
                  className="mono"
                  value={expiry}
                  onChange={(event) => setExpiry(formatExpiry(event.target.value))}
                  inputMode="numeric"
                  placeholder="MM/YY"
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="card-name">Name on card</label>
                <input
                  id="card-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="card-cvv">CVV</label>
                <input
                  id="card-cvv"
                  className="mono"
                  value={cvv}
                  onChange={(event) => setCvv(event.target.value)}
                  inputMode="numeric"
                  required
                />
              </div>

              <h2 className="dz-head">Billing address</h2>

              <div className="field">
                <label htmlFor="billing-line1">Address line 1</label>
                <input
                  id="billing-line1"
                  value={line1}
                  onChange={(event) => setLine1(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="billing-line2">Address line 2 (optional)</label>
                <input
                  id="billing-line2"
                  value={line2}
                  onChange={(event) => setLine2(event.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="billing-city">City</label>
                <input
                  id="billing-city"
                  value={city}
                  onChange={(event) => setCity(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="billing-state">State / Province / Region</label>
                <input
                  id="billing-state"
                  value={state}
                  onChange={(event) => setState(event.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="billing-postal-code">Postal code</label>
                <input
                  id="billing-postal-code"
                  className="mono"
                  value={postalCode}
                  onChange={(event) => setPostalCode(event.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="billing-country">Country</label>
                <input
                  id="billing-country"
                  value={country}
                  onChange={(event) => setCountry(event.target.value)}
                  required
                />
              </div>

              <p className="trust-copy">{CARD_TRUST_COPY}</p>

              <div className={styles.actions}>
                {needsPasskeySetup ? (
                  <PasskeySetup
                    onSetup={setUpPasskey}
                    busy={busy || denying}
                    cardName={ceremony.card.label}
                  />
                ) : (
                  <>
                    <button className={`${styles.btn} ${styles.btnPay}`} type="submit" disabled={busy || denying}>
                      {busy ? "Approving…" : "Save and confirm"}
                    </button>
                    {offerPasskeySetup && (
                      <PasskeySetup
                        onSetup={setUpPasskey}
                        busy={busy || denying}
                        cardName={ceremony.card.label}
                        variant="secondary"
                      />
                    )}
                  </>
                )}
                <button
                  className={`${styles.btn} ${styles.btnDangerOutline}`}
                  type="button"
                  onClick={() => void deny()}
                  disabled={busy || denying}
                >
                  {denying ? "Denying…" : "Deny"}
                </button>
              </div>
            </form>
          )}
        </section>
      )}
    </ApprovalFrame>
  );
}
