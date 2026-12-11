"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { WrongAccountNotice } from "../../../components/WrongAccountNotice";
import { ApprovalFrame, useApprovalEmbed } from "../../../components/ApprovalFrame";
import { PasskeySetup } from "../../../components/PasskeySetup";
import { ApiError, apiGet, apiPost } from "../../../lib/api";
import { errorText } from "../../../lib/error-text";
import {
  approvalErrorMessage,
  DEVICE_ENROLLMENT_REQUIRED_MESSAGE,
  getPairingState,
  isDeviceEnrollmentRequired,
  isUnlinkedSigningDevice,
  pairDevice,
  registerEnrolledDevice,
  WRONG_ACCOUNT_DEVICE_MESSAGE,
} from "../../../lib/pairing";
import { getVouchflow } from "../../../lib/vouchflow";
import {
  hostStatus,
  isFramePasskeyFailure,
  passkeysAllowedHere,
} from "../../../lib/approval-embed";
import { consequenceLine, revealQuestion } from "./copy";
import styles from "../../../daylight.module.css";

interface FetchCeremony {
  approval_id: string;
  status: "pending" | "approved" | "consumed" | "denied" | "expired" | "failed";
  credential: { reference: string; service: string | null; name: string };
  field: string | null;
  field_names: string[];
  agent: string;
  reason: string | null;
  expires_at: string;
  error?: string;
  payload: unknown;
  payload_sha256: string;
}

export default function CredentialFetchApprovalPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [ceremony, setCeremony] = useState<FetchCeremony | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsPasskeySetup, setNeedsPasskeySetup] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchCeremony = useCallback(
    () => apiGet<FetchCeremony>(`/v1/vault/fetch-approvals/${encodeURIComponent(id)}/ceremony`),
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
    router.replace(loginUrl(`/vault/fetch/${encodeURIComponent(id)}`));
  }, [id, inSheet, loginUrl, requireWindow, router]);

  // A signed-in browser opening this link attempts an automatic first-time claim
  // (refreshes an already-claimed device or binds an unseen browser). Removed
  // browsers are refused by the server and stay unclaimed until explicitly
  // re-enrolled. Keeping the in-flight promise lets `approve()` await it so an
  // immediate click never acts on stale enrollment state.
  type MountClaimOutcome = "claimed" | "unclaimed" | "enrollment_required";
  const claimPromiseRef = useRef<Promise<MountClaimOutcome> | null>(null);
  const [deviceClaimed, setDeviceClaimed] = useState(false);
  const [deviceEnrollmentRequired, setDeviceEnrollmentRequired] = useState(false);
  useEffect(() => {
    const promise: Promise<MountClaimOutcome> = registerEnrolledDevice({ auto: true }).then(
      (claimed) => {
        setDeviceClaimed(claimed);
        if (claimed) setDeviceEnrollmentRequired(false);
        return claimed ? "claimed" : "unclaimed";
      },
      (caught) => {
        if (isDeviceEnrollmentRequired(caught)) {
          setDeviceClaimed(false);
          setDeviceEnrollmentRequired(true);
          return "enrollment_required";
        }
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
    let claimedNow = deviceClaimed;
    let enrollmentRequiredNow = deviceEnrollmentRequired;
    try {
      const mountClaim =
        claimPromiseRef.current !== null ? await claimPromiseRef.current : "unclaimed";
      claimedNow = deviceClaimed || mountClaim === "claimed";
      enrollmentRequiredNow =
        !claimedNow && (deviceEnrollmentRequired || mountClaim === "enrollment_required");

      if (inSheet && !passkeysAllowedHere()) {
        requireWindow();
        return;
      }
      if (enrollmentRequiredNow) {
        if (inSheet) {
          requireWindow();
        } else {
          setNeedsPasskeySetup(true);
          setError(DEVICE_ENROLLMENT_REQUIRED_MESSAGE);
        }
        return;
      }
      const pairing = await getPairingState();
      if (!pairing.enrolled) {
        if (inSheet) requireWindow();
        else setNeedsPasskeySetup(true);
        return;
      }
      const signed = await getVouchflow().signPayload({
        context: "vault_credential_fetch",
        payload: ceremony.payload,
        minConfidence: "low",
      });
      await apiPost(
        `/v1/vault/fetch-approvals/${encodeURIComponent(ceremony.approval_id)}/approve`,
        { jws: signed.assertion },
      );
      setCeremony(await fetchCeremony());
      setNeedsPasskeySetup(false);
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
      if (inSheet && isFramePasskeyFailure(caught)) {
        requireWindow();
        return;
      }
      setError(approvalErrorMessage(caught, "Approval failed."));
    } finally {
      setBusy(false);
    }
  }, [
    ceremony,
    deviceClaimed,
    deviceEnrollmentRequired,
    fetchCeremony,
    inSheet,
    redirectToLogin,
    requireWindow,
  ]);

  const deny = useCallback(async () => {
    if (ceremony === null || ceremony.status !== "pending") return;
    setBusy(true);
    setError(null);
    try {
      await apiPost(
        `/v1/vault/fetch-approvals/${encodeURIComponent(ceremony.approval_id)}/deny`,
        {},
      );
      setCeremony(await fetchCeremony());
    } catch (caught) {
      setError(errorText(caught, "Denial failed."));
    } finally {
      setBusy(false);
    }
  }, [ceremony, fetchCeremony]);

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
      claimPromiseRef.current = Promise.resolve(claimed ? "claimed" : "unclaimed");
      setDeviceClaimed(claimed);
      if (claimed) setDeviceEnrollmentRequired(false);
      setNeedsPasskeySetup(false);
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

  const releasedFieldCount =
    ceremony === null ? 1 : ceremony.field === null ? ceremony.field_names.length : 1;
  const terminal =
    ceremony?.status === "approved"
      ? `Approved — the agent can now read ${releasedFieldCount === 1 ? "this secret" : "these secrets"} once. You can return to your agent session.`
      : ceremony?.status === "consumed"
        ? `The agent has read ${releasedFieldCount === 1 ? "this secret" : "these secrets"}. This approval is spent and cannot be used again.`
        : ceremony?.status === "denied"
          ? "Denied — no value was released."
          : ceremony?.status === "expired"
            ? "This fetch approval has expired. No value was released."
            : ceremony?.status === "failed"
              ? `The vault refused this fetch${ceremony.error ? `: ${ceremony.error}` : "."}`
              : null;
  const pending = ceremony?.status === "pending";
  const question =
    ceremony === null
      ? null
      : revealQuestion(ceremony.credential, ceremony.field, ceremony.field_names);

  return (
    <ApprovalFrame
      state={embedState}
      approvalId={id}
      status={ceremony === null ? null : hostStatus("credential_fetch", ceremony.status)}
    >
      {pending && question !== null && (
        <div className={styles.approvalHead}>
          <h1
            className={`${styles.approvalTitle} ${styles.approvalQuestion}`}
            id="credential-target"
          >
            {question}
          </h1>
        </div>
      )}

      {error === WRONG_ACCOUNT_DEVICE_MESSAGE ? (
        <WrongAccountNotice approvalPath={`/vault/fetch/${encodeURIComponent(id)}`} />
      ) : error !== null ? (
        <div className={`app-banner err ${styles.banner} ${styles.bannerErr}`} role="alert">
          {error}
        </div>
      ) : null}
      {ceremony === null && error === null && <p className={styles.approvalSub}>Loading…</p>}
      {terminal !== null && (
        <h1
          className={`${styles.banner} ${styles.bannerHeading}${ceremony?.status === "approved" ? ` ${styles.bannerOk}` : ""}`}
        >
          {terminal}
        </h1>
      )}

      {pending && ceremony !== null && (
        <section className={styles.approvalCard} aria-labelledby="credential-target">
          <div className={styles.approvalCardHead}>
            <p className={styles.approvalMetaLine}>Requested by {ceremony.agent}</p>
            <span className={`${styles.tag} ${styles.tagAuth}`}>Credential reveal</span>
          </div>
          {ceremony.reason !== null && (
            <dl className={styles.reasonBox}>
              <dt className={styles.reasonLabel}>Reason given</dt>
              <dd className={styles.reasonText}>“{ceremony.reason}”</dd>
            </dl>
          )}
          <p className={styles.consequenceText}>
            {consequenceLine(ceremony.expires_at, Date.now(), releasedFieldCount)}
          </p>

          {needsPasskeySetup ? (
            <div className={styles.actions}>
              <PasskeySetup onSetup={setUpPasskey} busy={busy} />
            </div>
          ) : (
            <div className={styles.actions}>
              <button
                className={`btn-primary ${styles.btn} ${styles.btnAuth}`}
                type="button"
                onClick={() => void approve()}
                disabled={busy}
              >
                {busy ? "Approving…" : "Approve reveal"}
              </button>
              <button
                className={`btn-deny ${styles.btn} ${styles.btnDangerOutline}`}
                type="button"
                onClick={() => void deny()}
                disabled={busy}
              >
                Deny
              </button>
            </div>
          )}
        </section>
      )}
    </ApprovalFrame>
  );
}
