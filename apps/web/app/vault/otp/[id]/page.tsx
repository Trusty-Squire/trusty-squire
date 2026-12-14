"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { WrongAccountNotice } from "../../../components/WrongAccountNotice";
import { ApprovalFrame, ApprovalRows, useApprovalEmbed } from "../../../components/ApprovalFrame";
import { PasskeySetup } from "../../../components/PasskeySetup";
import { ApiError, apiGet, apiPost } from "../../../lib/api";
import { errorText } from "../../../lib/error-text";
import { navigateTo } from "../../../lib/navigation";
import {
  approvalErrorMessage,
  BIOMETRIC_CANCELLED_MESSAGE,
  DEVICE_CLAIM_FAILED_MESSAGE,
  DEVICE_ENROLLMENT_REQUIRED_MESSAGE,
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
import { getVouchflow } from "../../../lib/vouchflow";
import {
  hostStatus,
  isFramePasskeyFailure,
  passkeysAllowedHere,
} from "../../../lib/approval-embed";
import { formatExpiryRemaining } from "../../fetch/[id]/copy";
import styles from "../../../daylight.module.css";

interface TotpCeremony {
  approval_id: string;
  status: "pending" | "approved" | "consumed" | "denied" | "expired" | "failed";
  credential: { reference: string; service: string | null; name: string };
  target_host: string;
  agent: string;
  requested_by?: string;
  reason: string | null;
  expires_at: string;
  payload: unknown;
  payload_sha256: string;
}

export default function TotpReleaseApprovalPage() {
  const { id } = useParams<{ id: string }>();
  const [ceremony, setCeremony] = useState<TotpCeremony | null>(null);
  const [busy, setBusy] = useState(false);
  const [denying, setDenying] = useState(false);
  const [needsPasskeySetup, setNeedsPasskeySetup] = useState(false);
  const [offerPasskeySetup, setOfferPasskeySetup] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchCeremony = useCallback(
    () => apiGet<TotpCeremony>(`/v1/vault/otp-approvals/${encodeURIComponent(id)}/ceremony`),
    [id],
  );
  const embedState = useApprovalEmbed(
    id,
    useCallback(async () => setCeremony(await fetchCeremony()), [fetchCeremony]),
  );
  const { embed, requireWindow, loginUrl } = embedState;
  const inSheet = embed?.mode === "sheet";

  const redirectToLogin = useCallback(() => {
    if (inSheet) {
      requireWindow();
      return;
    }
    navigateTo(loginUrl(`/vault/otp/${encodeURIComponent(id)}`));
  }, [id, inSheet, loginUrl, requireWindow]);

  type MountClaimOutcome = "claimed" | "unclaimed" | "enrollment_required";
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
        claimOutcomeRef.current = "unclaimed";
        return "unclaimed";
      },
    );
    claimPromiseRef.current = promise;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchCeremony()
      .then((value) => {
        if (!cancelled) setCeremony(value);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setError(errorText(caught, "Failed to load approval."));
      });
    return () => {
      cancelled = true;
    };
  }, [fetchCeremony]);

  const approve = useCallback(async () => {
    if (ceremony === null || ceremony.status !== "pending") return;
    setBusy(true);
    setError(null);
    let claimedNow = claimOutcomeRef.current === "claimed";
    let enrollmentRequiredNow = claimOutcomeRef.current === "enrollment_required";
    try {
      const mountClaim =
        claimPromiseRef.current !== null ? await claimPromiseRef.current : claimOutcomeRef.current;
      claimedNow = claimOutcomeRef.current === "claimed" || mountClaim === "claimed";
      enrollmentRequiredNow =
        !claimedNow &&
        (claimOutcomeRef.current === "enrollment_required" || mountClaim === "enrollment_required");

      if (inSheet && !passkeysAllowedHere()) {
        requireWindow();
        return;
      }
      if (enrollmentRequiredNow) {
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
        context: "vault_totp_release",
        payload: ceremony.payload,
        minConfidence: "low",
      });
      await apiPost(
        `/v1/vault/otp-approvals/${encodeURIComponent(ceremony.approval_id)}/approve`,
        { jws: signed.assertion },
      );
      setCeremony(await fetchCeremony());
      setNeedsPasskeySetup(false);
      setOfferPasskeySetup(false);
    } catch (caught) {
      if (isUnlinkedSigningDevice(caught)) {
        if (enrollmentRequiredNow) {
          if (inSheet) {
            requireWindow();
          } else {
            setNeedsPasskeySetup(true);
            setOfferPasskeySetup(false);
            setError(DEVICE_ENROLLMENT_REQUIRED_MESSAGE);
          }
          return;
        }
        if (claimedNow) {
          setError(WRONG_ACCOUNT_DEVICE_MESSAGE);
          return;
        }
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
      setError(approvalErrorMessage(caught, "Approval failed."));
    } finally {
      setBusy(false);
    }
  }, [ceremony, fetchCeremony, inSheet, redirectToLogin, requireWindow]);

  const deny = useCallback(async () => {
    if (ceremony === null || ceremony.status !== "pending") return;
    setDenying(true);
    setError(null);
    try {
      await apiPost(
        `/v1/vault/otp-approvals/${encodeURIComponent(ceremony.approval_id)}/deny`,
        {},
      );
      setCeremony(await fetchCeremony());
    } catch (caught) {
      setError(errorText(caught, "Denial failed."));
    } finally {
      setDenying(false);
    }
  }, [ceremony, fetchCeremony]);

  const setUpPasskey = useCallback(
    async (forceNew: boolean) => {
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
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          redirectToLogin();
          return;
        }
        throw caught;
      } finally {
        setBusy(false);
      }
    },
    [redirectToLogin],
  );

  const terminal =
    ceremony?.status === "approved"
      ? "Approved — the broker will fill one fresh 2FA code into the sign-in page without exposing the seed or code to the model."
      : ceremony?.status === "consumed"
        ? "Completed — one 2FA code was filled into the sign-in page."
        : ceremony?.status === "denied"
          ? "Denied — no 2FA code was released."
          : ceremony?.status === "expired"
            ? "This 2FA approval has expired."
            : ceremony?.status === "failed"
              ? "The vault could not release a 2FA code."
              : null;
  const pending = ceremony?.status === "pending";

  return (
    <ApprovalFrame
      state={embedState}
      approvalId={id}
      status={ceremony === null ? null : hostStatus("totp_release", ceremony.status)}
    >
      <div className={styles.approvalHead}>
        <h1 className={styles.approvalTitle}>Approve 2FA code</h1>
        {pending && (
          <p className={styles.approvalSub}>
            Releases a single ephemeral authenticator code directly into the sign-in form. Your
            authenticator seed never leaves the vault.
          </p>
        )}
      </div>

      {error === WRONG_ACCOUNT_DEVICE_MESSAGE ? (
        <WrongAccountNotice approvalPath={`/vault/otp/${encodeURIComponent(id)}`} />
      ) : error !== null ? (
        <div className={`app-banner err ${styles.banner} ${styles.bannerErr}`} role="alert">
          {error}
        </div>
      ) : null}
      {ceremony === null && error === null && <p className={styles.approvalSub}>Loading…</p>}
      {terminal !== null && (
        <div
          className={`${styles.banner}${ceremony?.status === "approved" || ceremony?.status === "consumed" ? ` ${styles.bannerOk}` : ""}`}
          role="status"
        >
          {terminal}
        </div>
      )}

      {pending && ceremony !== null && (
        <section className={styles.approvalCard} aria-labelledby="otp-target">
          <div className={styles.approvalCardHead}>
            <h2 className={styles.approvalTarget} id="otp-target">
              {ceremony.credential.name}
            </h2>
            <span className={`${styles.tag} ${styles.tagAuth}`}>2FA code</span>
          </div>
          <ApprovalRows
            rows={[
              { label: "Sign-in host", value: ceremony.target_host },
              { label: "Requested by", value: ceremony.requested_by ?? ceremony.agent },
              ...(ceremony.reason !== null ? [{ label: "Reason", value: `“${ceremony.reason}”` }] : []),
              { label: "Expires", value: `In ${formatExpiryRemaining(ceremony.expires_at)}` },
            ]}
          />

          <div className={styles.actions}>
            {needsPasskeySetup ? (
              <PasskeySetup onSetup={setUpPasskey} busy={busy || denying} />
            ) : (
              <>
                <button
                  className={`btn-primary ${styles.btn} ${styles.btnAuth}`}
                  type="button"
                  onClick={() => void approve()}
                  disabled={busy || denying}
                >
                  {busy ? "Approving…" : "Approve 2FA code"}
                </button>
                {offerPasskeySetup && (
                  <PasskeySetup
                    onSetup={setUpPasskey}
                    busy={busy || denying}
                    variant="secondary"
                  />
                )}
              </>
            )}
            <button
              className={`btn-deny ${styles.btn} ${styles.btnDangerOutline}`}
              type="button"
              onClick={() => void deny()}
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
