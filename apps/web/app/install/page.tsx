"use client";

// Screen 1 of web-first onboarding — runs inside the bot's Chrome so Google
// (and optionally GitHub) sign-ins seed the bot profile.
//
// Every step after Google sign-in is strictly optional: /claim runs as soon as
// Google returns so the CLI/agent is immediately connected and usable even if
// the user closes the tab. Clicking Skip/Continue records Finish so the broker
// closes the bot window and hands off to Screen 2 (/install/channels) in the
// user's real browser or phone.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ApiError, apiGet, apiPost } from "../lib/api";
import { useQueryParam } from "../lib/use-query-param";
import { SquireMark } from "../components/SquireMark";
import styles from "../daylight.module.css";
import {
  CoBrandHeroLockup,
  clearInstallFlowBrands,
  resolveInstallBrand,
  writeInstallChannelsBrand,
  type InstallBrandPayload,
  type ResolvedInstallBrand,
} from "./branding";
import {
  clearInstallCompletionProviders,
  finishInstallCeremony,
  recordInstallCompletionProvider,
  readInstallCompletionProviders,
} from "./completion";

type Provider = "google" | "github";
type InstallPairingStatus = "pending" | "claimed" | "delivered" | "expired";

const TOS_VERSION = "2026-12";
const subscribeToHydration = () => () => {};

interface InstallStatus {
  status: InstallPairingStatus;
  agent_identity?: string | null;
  app_name?: string | null;
  app_domain?: string | null;
  app_icon?: string | null;
}

interface WhoamiResponse {
  signed_in: boolean;
  account_id?: string;
  email?: string | null;
  identities: Provider[];
}

type PageState = "loading" | "wizard" | "expired" | "error";

function isInstallConfirmed(status: InstallStatus["status"]): boolean {
  return status === "claimed" || status === "delivered";
}

export default function InstallPage() {
  const router = useRouter();
  const canReadUrl = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const token = useQueryParam("token");
  const [page, setPage] = useState<PageState>("loading");
  const [agent, setAgent] = useState<string | null>(null);
  const [brandPayload, setBrandPayload] = useState<InstallBrandPayload | null>(null);
  const [brand, setBrand] = useState<ResolvedInstallBrand | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [identities, setIdentities] = useState<Provider[]>([]);
  const [installClaimed, setInstallClaimed] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState("");

  const returnedFromAuth = useQueryParam("claim") === "1";
  const returnedFromGithub = useQueryParam("gh") === "1";
  const [githubSessionFresh, setGithubSessionFresh] = useState(false);
  const [claimRejectedToken, setClaimRejectedToken] = useState<string | null>(null);
  const hasGoogle = identities.includes("google");
  const githubLinked = identities.includes("github");
  const confirmingClaim =
    token !== null &&
    token !== claimRejectedToken &&
    page === "wizard" &&
    returnedFromAuth &&
    hasGoogle &&
    !installClaimed;

  useEffect(() => {
    if (token === null) return;
    if (readInstallCompletionProviders(token).includes("github")) {
      void Promise.resolve().then(() => setGithubSessionFresh(true));
    }
  }, [token]);

  useEffect(() => {
    if (token === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const [state, whoami] = await Promise.all([
          apiGet<InstallStatus>(`/v1/mcp/install/${encodeURIComponent(token)}/state`),
          apiGet<WhoamiResponse>(`/v1/auth/whoami`),
        ]);
        if (cancelled) return;
        if (state.status === "expired") {
          setPage("expired");
          return;
        }
        setAgent(state.agent_identity ?? null);
        const payload: InstallBrandPayload = {
          agent_identity: state.agent_identity ?? null,
          app_name: state.app_name ?? null,
          app_domain: state.app_domain ?? null,
          app_icon: state.app_icon ?? null,
        };
        setBrandPayload(payload);
        setBrand(resolveInstallBrand(payload));
        // Clear any prior completed install's carried branding when entering an
        // install flow; branding is carried forward only after Finish succeeds.
        clearInstallFlowBrands();
        setEmail(whoami.email ?? null);
        setIdentities(whoami.identities);
        setInstallClaimed(isInstallConfirmed(state.status));
        setPage("wizard");
      } catch (err) {
        if (cancelled) return;
        setPage("error");
        setErrorText(err instanceof Error ? err.message : "Couldn't load this install request.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    if (!confirmingClaim || token === null) return;
    let cancelled = false;
    void (async () => {
      const claimUrl = `/v1/mcp/install/${encodeURIComponent(token)}/claim`;
      const basePayload: Record<string, unknown> = {
        ...(agent !== null ? { agent_identity: agent } : {}),
        tos_version: TOS_VERSION,
        consent_captcha_solver: true,
      };
      const extractConflictRevision = (data: unknown): number | undefined => {
        if (data === null || typeof data !== "object") return undefined;
        const prefs = (data as { preferences?: unknown }).preferences;
        if (prefs === null || typeof prefs !== "object") return undefined;
        const rev = (prefs as { revision?: unknown }).revision;
        return typeof rev === "number" && Number.isInteger(rev) && rev >= 0 ? rev : undefined;
      };
      let nextPayload: Record<string, unknown> = {
        ...basePayload,
        consent_operator_inbox_otp: true,
      };
      const MAX_CONFLICT_RETRIES = 3;
      for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
        try {
          await apiPost(claimUrl, nextPayload);
          if (cancelled) return;
          setInstallClaimed(true);
          router.replace(`/install?token=${encodeURIComponent(token)}`);
          return;
        } catch (err) {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 401) {
            setClaimRejectedToken(token);
            return;
          }
          if (
            err instanceof ApiError &&
            err.status === 409 &&
            err.message === "revision_conflict" &&
            attempt < MAX_CONFLICT_RETRIES
          ) {
            // A concurrent preference update (e.g. an opt-out) won: retry with
            // the latest revision and omit preferences so the newer choices stay untouched.
            const latestRevision = extractConflictRevision(err.data);
            nextPayload = {
              ...basePayload,
              ...(latestRevision !== undefined ? { expected_revision: latestRevision } : {}),
            };
            continue;
          }
          if (err instanceof ApiError && err.status === 409) {
            const state = await apiGet<InstallStatus>(
              `/v1/mcp/install/${encodeURIComponent(token)}/state`,
            ).catch(() => null);
            if (cancelled) return;
            if (state?.status === "expired") {
              setPage("expired");
              return;
            }
            if (state && isInstallConfirmed(state.status)) {
              setInstallClaimed(true);
              router.replace(`/install?token=${encodeURIComponent(token)}`);
              return;
            }
          }
          setPage("error");
          setErrorText(err instanceof Error ? err.message : "Install failed. Try again.");
          return;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [confirmingClaim, token, agent, router]);

  useEffect(() => {
    if (page !== "wizard" || confirmingClaim || githubLinked) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const whoami = await apiGet<WhoamiResponse>(`/v1/auth/whoami`);
        if (!cancelled) {
          setIdentities(whoami.identities);
          if (whoami.email !== undefined) setEmail(whoami.email);
        }
      } catch {
        // Ignore transient poll errors.
      }
    };
    const id = window.setInterval(tick, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [page, confirmingClaim, githubLinked]);

  const startGoogle = useCallback(() => {
    if (token === null) return;
    window.location.href =
      `/v1/auth/oauth/google/start?next=` +
      encodeURIComponent(`/install?token=${encodeURIComponent(token)}&claim=1`);
  }, [token]);

  const startGithub = useCallback(() => {
    if (token === null) return;
    window.location.href =
      `/v1/auth/oauth/github/start?next=` +
      encodeURIComponent(`/install?token=${encodeURIComponent(token)}&gh=1`);
  }, [token]);

  useEffect(() => {
    if (token !== null && returnedFromGithub && identities.includes("github")) {
      recordInstallCompletionProvider(token, "github");
      void Promise.resolve().then(() => setGithubSessionFresh(true));
    }
  }, [token, returnedFromGithub, identities]);

  const finish = useCallback(async () => {
    if (token === null || finishing) return;
    setFinishing(true);
    setFinishError("");
    const recorded = await finishInstallCeremony(
      token,
      () => {
        try {
          window.localStorage.removeItem(`ts-install-prefs:${token}`);
        } catch {}
        clearInstallCompletionProviders(token);
        writeInstallChannelsBrand(brandPayload, token);
        router.push("/install/channels");
      },
      apiPost,
    );
    if (!recorded) setFinishError("Couldn't finish setup. Please try again.");
    setFinishing(false);
  }, [router, token, finishing, brandPayload]);

  if (canReadUrl && token === null) {
    return (
      <Shell>
        <h1 className={styles.installTitle}>Invalid install link</h1>
        <p className={styles.installSub}>
          This link is missing its setup token. Run{" "}
          <code className={styles.codeInline}>npx @trusty-squire/mcp connect</code> again for a
          fresh one.
        </p>
      </Shell>
    );
  }

  if (page === "loading" || confirmingClaim) {
    return (
      <Shell brand={confirmingClaim ? brand : null}>
        <p className={styles.installLoading} role="status">
          <span className={styles.spinner} aria-hidden="true" />{" "}
          {confirmingClaim ? "Confirming setup…" : "Loading setup…"}
        </p>
      </Shell>
    );
  }

  if (page === "expired") {
    return (
      <Shell>
        <h1 className={styles.installTitle}>Install link expired</h1>
        <p className={styles.installSub}>
          Install links last 10 minutes. Run{" "}
          <code className={styles.codeInline}>npx @trusty-squire/mcp connect</code> again for a
          fresh one.
        </p>
      </Shell>
    );
  }

  if (page === "error") {
    return (
      <Shell>
        <h1 className={styles.installTitle}>Something went wrong</h1>
        <p className={styles.installSub}>{errorText}</p>
      </Shell>
    );
  }

  const step1Done = installClaimed && hasGoogle;
  const step2Done = githubSessionFresh;

  return (
    <Shell brand={brand}>
      <div className={styles.progressBar} aria-label="Onboarding progress">
        <span className={`${styles.progressStep} ${styles.progressStepActive}`}>
          1. Accounts &amp; Terms
        </span>
        <span className={styles.progressSep} aria-hidden="true">
          &rarr;
        </span>
        <span className={styles.progressStep}>2. Approvals &amp; Alerts</span>
      </div>

      <h1 className={styles.installTitle}>
        {brand !== null
          ? `${brand.displayName} uses Trusty Squire to connect your account`
          : "Set up Trusty Squire"}
      </h1>
      <p className={styles.installSub}>
        {brand !== null ? (
          <>
            Sign in once with Google so <strong>{brand.displayName}</strong> can create accounts
            and manage credentials under your identity. Every step after Google is optional.
          </>
        ) : (
          <>
            Sign in once with Google so your agents can create accounts under your identity. Every
            step after Google is optional.
          </>
        )}
      </p>

      {!step1Done ? (
        <>
          <section className={styles.consentBox} aria-label="Permissions and terms">
            <div className={styles.consentHeading}>
              {brand !== null
                ? `With Trusty Squire, ${brand.displayName} may:`
                : "With Trusty Squire, your agent may:"}
            </div>
            <ul className={styles.consentList}>
              <li>solve captchas or human challenges on your behalf</li>
              <li>poll your email inbox for 2FA or OTP codes</li>
              <li>create and use credentials</li>
            </ul>
            <p className={styles.consentLegal}>
              {brand !== null
                ? "By continuing, you agree to Trusty Squire\u2019s "
                : "By continuing, you agree to the "}
              <Link href="/terms" target="_blank" rel="noreferrer">
                Terms of Service
              </Link>{" "}
              and{" "}
              <Link href="/privacy" target="_blank" rel="noreferrer">
                Privacy Policy
              </Link>{" "}
              (v{TOS_VERSION}).
            </p>
          </section>

          <button
            className={`${styles.btn} ${styles.btnInk} ${styles.wizardFinish}`}
            type="button"
            onClick={startGoogle}
          >
            Agree &amp; Continue with Google
          </button>

          {brand !== null && (
            <div className={styles.custodyFoot}>
              <span>Protected by Trusty Squire &middot; Biometric approvals via Vouchflow</span>
            </div>
          )}
        </>
      ) : (
        <>
          <ol className={styles.wizard}>
            <WizardStep
              number={1}
              title="Google & Terms"
              hint={
                email !== null
                  ? `${email} · Terms v${TOS_VERSION} accepted`
                  : `Connected · Terms v${TOS_VERSION} accepted`
              }
              required
              status="done"
            />

            <WizardStep
              number={2}
              title="Add GitHub account"
              hint="Optional — recommended so your agent can sign up for dev tools like Vercel, Railway, and Supabase."
              status={step2Done ? "done" : "pending"}
            >
              {!step2Done ? (
                <div className={styles.wizardActions}>
                  {githubLinked && (
                    <span className={styles.wizardStepHint}>
                      GitHub is linked to your account. Sign in here to refresh the bot&apos;s
                      GitHub session.
                    </span>
                  )}
                  <button
                    className={`${styles.btn} ${styles.btnInk}`}
                    type="button"
                    onClick={startGithub}
                  >
                    {githubLinked ? "Sign in to GitHub" : "Connect GitHub"}
                  </button>
                  <button
                    className={styles.btn}
                    type="button"
                    data-install-finish="true"
                    onClick={finish}
                    disabled={finishing}
                  >
                    Skip &amp; continue &rarr;
                  </button>
                </div>
              ) : (
                <div className={styles.wizardActions}>
                  <span className={styles.wizardStepHint}>GitHub session ready.</span>
                  <button className={styles.btn} type="button" onClick={startGithub}>
                    Re-sign in to GitHub
                  </button>
                </div>
              )}
            </WizardStep>
          </ol>

          <p className={`${styles.callout} ${styles.calloutAuth}`} style={{ marginTop: 14 }}>
            Next: this window closes and moves you to your own browser for optional biometric
            approvals and Telegram alerts.
          </p>

          {finishError && (
            <p className={`${styles.banner} ${styles.bannerErr}`} role="alert">
              {finishError}
            </p>
          )}
          {step2Done && (
            <button
              className={`${styles.btn} ${styles.btnInk} ${styles.wizardFinish}`}
              type="button"
              data-install-finish="true"
              onClick={finish}
              disabled={finishing}
            >
              Continue to Approvals &amp; Alerts &rarr;
            </button>
          )}
        </>
      )}
    </Shell>
  );
}

function Shell({
  children,
  brand = null,
}: {
  children: React.ReactNode;
  brand?: ResolvedInstallBrand | null;
}) {
  return (
    <main className={`${styles.daylight} ${styles.installWrap}`}>
      <div className={styles.installCard}>
        {brand !== null ? (
          <CoBrandHeroLockup brand={brand} />
        ) : (
          <div className={styles.installBrand}>
            <span className={styles.brand}>
              <SquireMark size={24} />
              <span>trusty squire.</span>
            </span>
          </div>
        )}
        {children}
      </div>
    </main>
  );
}

type StepStatus = "pending" | "done" | "skipped";

function StepCheckIcon() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  );
}

function WizardStep({
  number,
  title,
  hint,
  required,
  status,
  children,
}: {
  number: number;
  title: string;
  hint?: string;
  required?: boolean;
  status: StepStatus;
  children?: React.ReactNode;
}) {
  return (
    <li className={`${styles.wizardStep}${status === "done" ? ` ${styles.wizardStepDone}` : ""}`}>
      <div className={styles.wizardStepHead}>
        <span className={styles.wizardStepNum} aria-hidden="true">
          {status === "done" ? <StepCheckIcon /> : number}
        </span>
        <div className={styles.wizardStepBody}>
          <div className={styles.wizardStepTitle}>
            {title}
            <span className={styles.wizardStepTag}>{required ? "Done" : "Optional"}</span>
          </div>
          {hint !== undefined && <div className={styles.wizardStepHint}>{hint}</div>}
        </div>
      </div>
      {children !== undefined && <div className={styles.wizardStepActions}>{children}</div>}
    </li>
  );
}
