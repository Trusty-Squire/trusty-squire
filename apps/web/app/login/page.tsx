"use client";

import Link from "next/link";
import { OAuthButtons } from "../components/OAuthButtons";
import { SquireMark } from "../components/SquireMark";
import styles from "../daylight.module.css";
import { useQueryParam } from "../lib/use-query-param";

const ERRORS: Record<string, string> = {
  denied: "Sign-in was cancelled.",
  oauth_failed: "Sign-in didn't complete. Please try again.",
  state_mismatch: "Your sign-in session expired. Please try again.",
};

export default function LoginPage() {
  const errorCode = useQueryParam("error");
  const next = useQueryParam("next") ?? undefined;
  const error =
    errorCode !== null
      ? (ERRORS[errorCode] ?? "Sign-in failed. Please try again.")
      : null;

  return (
    <main className={`${styles.daylight} ${styles.login}`}>
      <section className={styles.loginAuth}>
        <div className={styles.loginBrand}>
          <Link className={styles.brand} href="/" aria-label="Trusty Squire">
            <SquireMark size={24} />
            <span aria-hidden="true">trusty squire.</span>
          </Link>
        </div>
        <h1 className={styles.loginTitle}>Sign in</h1>
        <p className={styles.loginSub}>Your vault and connected agents, in one place.</p>
        <OAuthButtons next={next} />
        {error !== null && (
          <p className={styles.loginError} role="alert">
            {error}
          </p>
        )}
        <div className={styles.loginFoot}>Secured · OAuth only · No passwords stored</div>
      </section>

      <section className={styles.loginStage} aria-hidden="true">
        <div className={styles.loginGrid} />
        <div className={styles.loginStatement}>
          <div className={styles.loginLead}>
            Your keys, <em>collected by your squire,</em> handled like a tool.
          </div>
          <div className={styles.loginGuarantees}>
            <span className={styles.loginChip}>Encrypted at rest</span>
            <span className={styles.loginChip}>Used only via the proxy</span>
            <span className={styles.loginChip}>Never shown to an agent</span>
          </div>
        </div>
      </section>
    </main>
  );
}
