"use client";

// Screen 1 of web-first onboarding — runs inside the bot's Chrome so Google
// (and optionally GitHub) sign-ins seed the bot profile.
//
// Every step after Google sign-in is strictly optional: /claim runs as soon as
// Google returns so the CLI/agent is immediately connected and usable even if
// the user closes the tab. Clicking Skip/Continue records Finish so the broker
// closes the bot window and hands off to Screen 2 (/install/channels) in the
// user's real browser or phone.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ApiError, apiGet, apiPost } from "../lib/api";
import { useQueryParam } from "../lib/use-query-param";
import { SquireMark } from "../components/SquireMark";
import styles from "../daylight.module.css";
import {
  clearInstallCompletionProviders,
  finishInstallCeremony,
  recordInstallCompletionProvider,
  readInstallCompletionProviders,
} from "./completion";

type Provider = "google" | "github";
type InstallPairingStatus = "pending" | "claimed" | "delivered" | "expired";

const TOS_VERSION = "2026-12";

interface InstallStatus {
  status: InstallPairingStatus;
  agent_identity?: string | null;
}

interface WhoamiResponse {
  signed_in: boolean;
  account_id?: string;
  email?: string | null;
  identities: Provider[];
}

interface OnboardingConsents {
  consent_operator_inbox_otp: boolean;
  consent_captcha_solver: boolean;
}

function readStoredConsents(): OnboardingConsents {
  const fallback: OnboardingConsents = {
    consent_operator_inbox_otp: true,
    consent_captcha_solver: true,
  };
  if (typeof window === "undefined") return fallback;
  const token = new URLSearchParams(window.location.search).get("token");
  if (token === null) return fallback;
  try {
    const raw = window.localStorage.getItem(`ts-install-prefs:${token}`);
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw) as Partial<OnboardingConsents>;
    return {
      consent_operator_inbox_otp: parsed.consent_operator_inbox_otp !== false,
      consent_captcha_solver: parsed.consent_captcha_solver !== false,
    };
  } catch {
    return fallback;
  }
}

type PageState = "loading" | "wizard" | "expired" | "error";

function isInstallConfirmed(status: InstallStatus["status"]): boolean {
  return status === "claimed" || status === "delivered";
}

export default function InstallPage() {
  const router = useRouter();
  const token = useQueryParam("token");
  const [page, setPage] = useState<PageState>("loading");
  const [agent, setAgent] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [identities, setIdentities] = useState<Provider[]>([]);
  const [installClaimed, setInstallClaimed] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState("");
  const [consents, setConsents] = useState<OnboardingConsents>(readStoredConsents);

  const returnedFromAuth = useQueryParam("claim") === "1";
  const returnedFromGithub = useQueryParam("gh") === "1";
  const [githubSessionFresh, setGithubSessionFresh] = useState(false);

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
    if (token === null) return;
    try {
      window.localStorage.setItem(`ts-install-prefs:${token}`, JSON.stringify(consents));
    } catch {
      /* advisory only */
    }
  }, [token, consents]);

  useEffect(() => {
    if (
      !returnedFromAuth ||
      token === null ||
      page !== "wizard" ||
      installClaimed ||
      !identities.includes("google")
    ) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        await apiPost(`/v1/mcp/install/${encodeURIComponent(token)}/claim`, {
          ...(agent !== null ? { agent_identity: agent } : {}),
          tos_version: TOS_VERSION,
          consent_operator_inbox_otp: consents.consent_operator_inbox_otp,
          consent_captcha_solver: consents.consent_captcha_solver,
        });
        if (cancelled) return;
        setInstallClaimed(true);
        router.replace(`/install?token=${encodeURIComponent(token)}`);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          const state = await apiGet<InstallStatus>(
            `/v1/mcp/install/${encodeURIComponent(token)}/state`,
          );
          if (cancelled) return;
          if (state.status === "expired") {
            setPage("expired");
            return;
          }
          if (isInstallConfirmed(state.status)) {
            setInstallClaimed(true);
            router.replace(`/install?token=${encodeURIComponent(token)}`);
            return;
          }
        }
        setPage("error");
        setErrorText(err instanceof Error ? err.message : "Install failed. Try again.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    returnedFromAuth,
    token,
    page,
    installClaimed,
    identities,
    agent,
    router,
    consents,
  ]);

  useEffect(() => {
    if (page !== "wizard") return;
    if (identities.includes("github")) return;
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
  }, [page, identities]);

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
        router.push("/install/done");
      },
      apiPost,
    );
    if (!recorded) setFinishError("Couldn't finish setup. Please try again.");
    setFinishing(false);
  }, [router, token, finishing]);

  if (token === null) {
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

  if (page === "loading") {
    return (
      <Shell>
        <p className={styles.installLoading}>
          <span className={styles.spinner} aria-hidden="true" /> Loading setup&hellip;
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

  const step1Done = installClaimed && identities.includes("google");
  const githubLinked = identities.includes("github");
  const step2Done = githubSessionFresh;

  return (
    <Shell>
      <div className={styles.progressBar} aria-label="Onboarding progress">
        <span className={`${styles.progressStep} ${styles.progressStepActive}`}>
          1. Accounts &amp; Terms
        </span>
        <span className={styles.progressSep} aria-hidden="true">
          &rarr;
        </span>
        <span className={styles.progressStep}>2. Approvals &amp; Alerts</span>
      </div>

      <h1 className={styles.installTitle}>Set up Trusty Squire</h1>
      <p className={styles.installSub}>
        Sign in once with Google so your agents can create accounts under your identity. Every step
        after Google is optional.
      </p>

      {!step1Done ? (
        <>
          <section className={styles.consentBox} aria-label="Permissions and terms">
            <div className={styles.consentHeading}>Permissions &amp; Terms</div>
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                checked={consents.consent_operator_inbox_otp}
                onChange={(event) =>
                  setConsents((c) => ({
                    ...c,
                    consent_operator_inbox_otp: event.currentTarget.checked,
                  }))
                }
              />
              <span>
                <b>Verification code reading</b>
                Read only OTP and signup verification emails matching services you ask your agent to
                handle.
              </span>
            </label>
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                checked={consents.consent_captcha_solver}
                onChange={(event) =>
                  setConsents((c) => ({
                    ...c,
                    consent_captcha_solver: event.currentTarget.checked,
                  }))
                }
              />
              <span>
                <b>Captcha &amp; human-solver handling</b>
                Clear routine captchas and route hard challenges for resolution under our Terms and
                Privacy Policy.
              </span>
            </label>
            <p className={styles.consentLegal}>
              By continuing, you agree to the{" "}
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
          <button
            className={`${styles.btn} ${styles.btnInk} ${styles.wizardFinish}`}
            type="button"
            onClick={finish}
            disabled={finishing}
          >
            {step2Done ? "Continue to Approvals & Alerts →" : "Finish without GitHub"}
          </button>
        </>
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className={`${styles.daylight} ${styles.installWrap}`}>
      <div className={styles.installCard}>
        <div className={styles.installBrand}>
          <span className={styles.brand}>
            <SquireMark size={24} />
            <span>trusty squire.</span>
          </span>
        </div>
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
