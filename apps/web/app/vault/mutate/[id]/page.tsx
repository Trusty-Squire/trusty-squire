"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { WrongAccountNotice } from "../../../components/WrongAccountNotice";
import {
  ApprovalFrame,
  ApprovalRows,
  useApprovalEmbed,
  type ApprovalRow,
} from "../../../components/ApprovalFrame";
import { PasskeySetup } from "../../../components/PasskeySetup";
import { ApiError, apiGet, apiPost } from "../../../lib/api";
import { credentialDisplayName } from "../../../lib/approval-display";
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
import styles from "../../../daylight.module.css";

interface EditableMetadata {
  label: string;
  allowed_hosts: string[];
  login_hosts: string[];
  auth_strategy: string | null;
}

interface MutationCeremony {
  approval_id: string;
  status: "pending" | "approved" | "failed" | "denied" | "expired";
  operation: "edit" | "delete";
  credential: { reference: string; service: string | null; name: string };
  requested_by?: string;
  before: EditableMetadata;
  after: EditableMetadata | null;
  expires_at: string;
  payload: unknown;
  payload_sha256: string;
}

const hostRows = [
  ["allowed_hosts", "Allowed hosts"],
  ["login_hosts", "Login hosts"],
] as const;

function formatHosts(hosts: string[]): string {
  return hosts.join(", ") || "None";
}

function formatAuthentication(strategy: string | null): string {
  return strategy?.replaceAll("_", " ") ?? "—";
}

function metadataRows(metadata: EditableMetadata): ApprovalRow[] {
  return [
    ...(metadata.label === "default" ? [] : [{ label: "Name", value: metadata.label }]),
    ...hostRows.map(([key, label]) => ({ label, value: formatHosts(metadata[key]), mono: true })),
    { label: "Authentication", value: formatAuthentication(metadata.auth_strategy) },
  ];
}

function metadataChanges({ before, after }: MutationCeremony): ApprovalRow[] {
  if (after === null) return metadataRows(before);

  const changes: ApprovalRow[] = [];
  if (before.label !== after.label) {
    const name = (label: string) => (label === "default" ? "Unnamed" : `“${label}”`);
    changes.push({ label: "Name", value: `${name(before.label)} → ${name(after.label)}` });
  }
  for (const [key, label] of hostRows) {
    const previous = before[key];
    const proposed = after[key];
    if (
      previous.length !== proposed.length ||
      previous.some((host, index) => host !== proposed[index])
    ) {
      changes.push({
        label,
        value: `${formatHosts(previous)} → ${formatHosts(proposed)}`,
        mono: true,
      });
    }
  }
  if (before.auth_strategy !== after.auth_strategy) {
    changes.push({
      label: "Authentication",
      value: `${formatAuthentication(before.auth_strategy)} → ${formatAuthentication(after.auth_strategy)}`,
    });
  }
  return changes.length > 0 ? changes : metadataRows(before);
}

export default function CredentialMutationApprovalPage() {
  const { id } = useParams<{ id: string }>();
  const [ceremony, setCeremony] = useState<MutationCeremony | null>(null);
  const [busy, setBusy] = useState(false);
  const [denying, setDenying] = useState(false);
  const [needsPasskeySetup, setNeedsPasskeySetup] = useState(false);
  const [offerPasskeySetup, setOfferPasskeySetup] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchCeremony = useCallback(
    () =>
      apiGet<MutationCeremony>(`/v1/vault/mutation-approvals/${encodeURIComponent(id)}/ceremony`),
    [id],
  );
  const embedState = useApprovalEmbed(
    id,
    useCallback(async () => setCeremony(await fetchCeremony()), [fetchCeremony]),
  );
  const { embed, requireWindow, loginUrl } = embedState;
  const inSheet = embed?.mode === "sheet";

  // Sign-in cannot complete inside another app's sheet; a window of our own can.
  const redirectToLogin = useCallback(() => {
    if (inSheet) {
      requireWindow();
      return;
    }
    navigateTo(loginUrl(`/vault/mutate/${encodeURIComponent(id)}`));
  }, [id, inSheet, loginUrl, requireWindow]);

  // A signed-in browser opening this link attempts an automatic first-time claim
  // (refreshes an already-claimed device or binds an unseen browser). Removed
  // browsers are refused by the server and stay unclaimed until explicitly
  // re-enrolled. Keeping the in-flight promise lets `approve()` await it so an
  // immediate click never acts on stale enrollment state.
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
        context: "vault_credential_mutation",
        payload: ceremony.payload,
        minConfidence: "low",
      });
      await apiPost(
        `/v1/vault/mutation-approvals/${encodeURIComponent(ceremony.approval_id)}/approve`,
        { jws: signed.assertion },
      );
      setCeremony(await fetchCeremony());
      setNeedsPasskeySetup(false);
      setOfferPasskeySetup(false);
    } catch (caught) {
      // An unclaimed passkey on a signed-OUT browser is recoverable: signing in
      // claims it on the way back. Once the claim HAS landed, the same refusal
      // means the session is a different account, so bouncing to login again
      // would only repeat itself.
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
    setDenying(true);
    setError(null);
    try {
      await apiPost(`/v1/approvals/${encodeURIComponent(id)}/deny`, {});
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
      // Setting up here needed a session (the /v1/vault/e2e probe above), so
      // this is the moment the new device can be claimed for the account — and
      // a claim that lands here counts, or the next refusal would send a human
      // who already has a session back through login for nothing.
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
  }, [redirectToLogin]);

  const isDelete = ceremony?.operation === "delete";
  const terminal =
    ceremony?.status === "approved"
      ? isDelete
        ? "Approved — credential deleted. You can return to your agent."
        : "Approved — credential updated. You can return to your agent."
      : ceremony?.status === "denied"
        ? "Denied — no change made."
        : ceremony?.status === "expired"
        ? "This credential mutation approval has expired."
        : ceremony?.status === "failed"
          ? "The vault could not change this credential."
          : null;

  return (
    <ApprovalFrame
      state={embedState}
      approvalId={id}
      status={ceremony === null ? null : hostStatus("credential_mutation", ceremony.status)}
    >
      <div className={styles.approvalHead}>
        <h1 className={styles.approvalTitle}>
          {isDelete ? "Approve credential delete" : "Approve credential edit"}
        </h1>
        <p className={styles.approvalSub}>
          {isDelete
            ? "Confirm with your passkey to remove this credential from agent use."
            : "Confirm with your passkey to update this credential."}
        </p>
      </div>

      {error === WRONG_ACCOUNT_DEVICE_MESSAGE ? (
        <WrongAccountNotice approvalPath={`/vault/mutate/${encodeURIComponent(id)}`} />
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
        <section className={styles.approvalCard} aria-labelledby="credential-target">
          <div className={styles.approvalCardHead}>
            <h2 className={styles.approvalTarget} id="credential-target">
              {credentialDisplayName(ceremony.credential)}
            </h2>
            <span
              className={`${styles.tag} ${isDelete ? styles.tagDanger : styles.tagAuth}`}
            >
              {isDelete ? "Delete" : "Edit"}
            </span>
          </div>
          <ApprovalRows
            rows={[
              ...(isDelete ? [] : metadataChanges(ceremony)),
              ...(ceremony.requested_by ? [{ label: "Requested by", value: ceremony.requested_by }] : []),
            ]}
          />
          {isDelete && ceremony.status === "pending" && (
            <div className={`${styles.banner} ${styles.bannerErr}`}>
              Removes this credential from agent use.
            </div>
          )}

          {ceremony.status === "pending" && (
            <div className={styles.actions}>
              {needsPasskeySetup ? (
                <PasskeySetup onSetup={setUpPasskey} busy={busy || denying} />
              ) : (
                <>
                  <button
                    className={`${styles.btn} ${isDelete ? styles.btnDangerSolid : styles.btnAuth}`}
                    type="button"
                    onClick={() => void approve()}
                    disabled={busy || denying}
                  >
                    {busy ? "Approving…" : isDelete ? "Approve delete" : "Approve edit"}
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
                className={`${styles.btn} ${styles.btnDangerOutline}`}
                type="button"
                onClick={() => void deny()}
                disabled={busy || denying}
              >
                {denying ? "Denying…" : "Deny"}
              </button>
            </div>
          )}
        </section>
      )}
    </ApprovalFrame>
  );
}
