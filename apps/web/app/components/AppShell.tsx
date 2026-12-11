"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { apiGet, apiPost } from "../lib/api";
import styles from "../vault/console.module.css";
import { Shield } from "./Shield";
import { SquireMark } from "./SquireMark";

interface WhoamiPayload {
  signed_in: boolean;
  email: string | null;
  display_name: string | null;
}

export function AppShell({
  children,
  anonymous = false,
  vaultCount,
  activityCount,
}: {
  children: ReactNode;
  anonymous?: boolean;
  vaultCount?: number;
  activityCount?: number;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [account, setAccount] = useState<WhoamiPayload | null>(null);

  useEffect(() => {
    if (anonymous) return;
    let stopped = false;
    apiGet<WhoamiPayload>("/v1/auth/whoami")
      .then((res) => {
        if (!stopped && res?.signed_in === true) {
          setAccount(res);
        }
      })
      .catch(() => {
        /* best-effort sidebar identity */
      });
    return () => {
      stopped = true;
    };
  }, [anonymous]);

  async function signOut() {
    try {
      await apiPost("/v1/auth/logout");
    } catch {
      /* already signed out — fall through to the redirect */
    }
    router.push("/");
  }

  // Anonymous approval frames (/vault/pay/*, /vault/fetch/*, /vault/mutate*) keep
  // their existing minimal shell untouched.
  if (anonymous) {
    return (
      <div className="app-shell">
        <header className="app-nav">
          <Link className="brand" href="/">
            <Shield glyph />
            Trusty Squire
          </Link>
        </header>
        <main className="app-main">{children}</main>
      </div>
    );
  }

  const onActivity = pathname === "/vault/activity" || pathname.startsWith("/vault/activity/");
  const onSettings = pathname === "/vault/settings" || pathname.startsWith("/vault/settings/");
  const onVault = !onActivity && !onSettings;

  const accountName =
    account?.display_name ??
    (account?.email !== null && account?.email !== undefined
      ? account.email.split("@")[0]
      : null);

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar} aria-label="Console navigation">
        <Link className={styles.brand} href="/vault">
          <SquireMark size={21} />
          <span>trusty squire.</span>
        </Link>

        <nav className={styles.nav} aria-label="Console sections">
          <Link
            className={`${styles.navBtn}${onVault ? ` ${styles.navBtnActive}` : ""}`}
            href="/vault"
            aria-current={onVault ? "page" : undefined}
          >
            <span>Vault</span>
            {vaultCount !== undefined && <span className={styles.navCount}>{vaultCount}</span>}
          </Link>
          <Link
            className={`${styles.navBtn}${onActivity ? ` ${styles.navBtnActive}` : ""}`}
            href="/vault/activity"
            aria-current={onActivity ? "page" : undefined}
          >
            <span>Activity</span>
            {activityCount !== undefined && (
              <span className={styles.navCount}>{activityCount}</span>
            )}
          </Link>
          <Link
            className={`${styles.navBtn}${onSettings ? ` ${styles.navBtnActive}` : ""}`}
            href="/vault/settings"
            aria-current={onSettings ? "page" : undefined}
          >
            <span>Connections &amp; Settings</span>
          </Link>
        </nav>

        <div className={styles.acctFoot}>
          {accountName !== null && <div className={styles.acctName}>{accountName}</div>}
          {account?.email !== null && account?.email !== undefined && (
            <div className={styles.acctSub}>{account.email}</div>
          )}
          <button type="button" className={styles.acctSignOut} onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </aside>

      <main className={styles.main}>{children}</main>
    </div>
  );
}
