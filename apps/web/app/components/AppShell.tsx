"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { apiGet, apiPost } from "../lib/api";
import { fetchFirstActivity, mergeActivity } from "../lib/activity-feed";
import styles from "../vault/console.module.css";
import { Shield } from "./Shield";
import { SquireMark } from "./SquireMark";

interface PlanStatus {
  subscription_status: string;
  cancel_at: string | null;
}

interface StatusFlags {
  billing_enabled: boolean;
}

interface WhoamiPayload {
  signed_in: boolean;
  email: string | null;
  display_name: string | null;
}

const CONSOLE_V4_ROUTES = new Set([
  "/vault",
  "/vault/activity",
  "/vault/settings",
  "/vault/new",
  "/vault/card",
  "/agents",
  "/billing",
]);

function isPro(status: PlanStatus | null): boolean {
  return (
    status !== null &&
    (status.subscription_status === "active" || status.subscription_status === "trialing")
  );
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
  const isConsoleV4 = !anonymous && CONSOLE_V4_ROUTES.has(pathname);

  const [plan, setPlan] = useState<PlanStatus | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [billingEnabled, setBillingEnabled] = useState(false);
  const [account, setAccount] = useState<WhoamiPayload | null>(null);
  const [fetchedVaultCount, setFetchedVaultCount] = useState<number | undefined>(undefined);
  const [fetchedActivityCount, setFetchedActivityCount] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (anonymous) return;
    let stopped = false;
    apiGet<StatusFlags>("/v1/status")
      .then((s) => {
        if (!stopped && s !== undefined && s !== null) {
          setBillingEnabled(s.billing_enabled === true);
        }
      })
      .catch(() => {
        /* keep billing hidden on error */
      });
    return () => {
      stopped = true;
    };
  }, [anonymous]);

  useEffect(() => {
    if (anonymous || isConsoleV4 || !billingEnabled) return;
    let stopped = false;
    apiGet<PlanStatus>("/v1/billing/status")
      .then((s) => {
        if (!stopped) setPlan(s);
      })
      .catch(() => {
        /* no pill on error */
      });
    return () => {
      stopped = true;
    };
  }, [anonymous, isConsoleV4, billingEnabled]);

  useEffect(() => {
    if (!isConsoleV4) return;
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
  }, [isConsoleV4]);

  // Populate inactive tab counts so Vault and Activity badges always match the
  // approved Console v4 layout on desktop and mobile regardless of active route.
  useEffect(() => {
    if (!isConsoleV4) return;
    let stopped = false;
    if (vaultCount === undefined) {
      Promise.all([
        apiGet<{ credentials: unknown[] }>("/v1/vault/credentials"),
        apiGet<unknown[]>("/v1/vault/e2e"),
      ])
        .then(([credRes, cardRes]) => {
          if (!stopped && Array.isArray(credRes?.credentials) && Array.isArray(cardRes)) {
            setFetchedVaultCount(credRes.credentials.length + cardRes.length);
          }
        })
        .catch(() => {
          /* best-effort inactive tab badge */
        });
    }
    if (activityCount === undefined) {
      // Same merged first page the Activity page shows, so successful daily
      // proxy usage counts too.
      fetchFirstActivity()
        .then(({ audit, daily }) => {
          if (!stopped) {
            setFetchedActivityCount(
              mergeActivity(audit.events, daily.totals, audit.next_before, daily.next_before)
                .length,
            );
          }
        })
        .catch(() => {
          /* best-effort inactive tab badge */
        });
    }
    return () => {
      stopped = true;
    };
  }, [isConsoleV4, vaultCount, activityCount]);

  async function signOut() {
    setMenuOpen(false);
    try {
      await apiPost("/v1/auth/logout");
    } catch {
      /* already signed out — fall through to the redirect */
    }
    router.push("/");
  }

  if (!isConsoleV4) {
    return (
      <div className="app-shell">
        <header className="app-nav">
          <Link className="brand" href={anonymous ? "/" : "/vault"}>
            <Shield glyph />
            Trusty Squire
          </Link>
          {!anonymous && (
            <div className="nav-r">
              <Link className={pathname === "/vault" ? "on" : ""} href="/vault">
                Vault
              </Link>
              <Link className={pathname === "/vault/card" ? "on" : ""} href="/vault/card">
                Cards
              </Link>
              <Link className={pathname === "/vault/activity" ? "on" : ""} href="/vault/activity">
                Activity
              </Link>
              <Link className={pathname === "/services" ? "on" : ""} href="/services">
                Services
              </Link>
              <Link className={pathname === "/agents" ? "on" : ""} href="/agents">
                Agents
              </Link>

              {billingEnabled &&
                plan !== null &&
                (isPro(plan) ? (
                  <span className="plan-chip">Pro</span>
                ) : (
                  <Link className="plan-cta" href="/billing" title="Upgrade to Pro">
                    Upgrade
                  </Link>
                ))}

              <div className="acct-menu">
                <button
                  type="button"
                  className="acct-trigger"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((v) => !v)}
                >
                  Account
                  <span className="acct-caret" aria-hidden>
                    ▾
                  </span>
                </button>
                {menuOpen && (
                  <>
                    <div
                      className="acct-backdrop"
                      onClick={() => setMenuOpen(false)}
                      aria-hidden
                    />
                    <div className="acct-dropdown" role="menu">
                      <Link
                        className={`mobile-nav-link${pathname === "/vault" ? " on" : ""}`}
                        role="menuitem"
                        href="/vault"
                        onClick={() => setMenuOpen(false)}
                      >
                        Vault
                      </Link>
                      <Link
                        className={`mobile-nav-link${pathname === "/vault/card" ? " on" : ""}`}
                        role="menuitem"
                        href="/vault/card"
                        onClick={() => setMenuOpen(false)}
                      >
                        Cards
                      </Link>
                      <Link
                        className={`mobile-nav-link${pathname === "/vault/activity" ? " on" : ""}`}
                        role="menuitem"
                        href="/vault/activity"
                        onClick={() => setMenuOpen(false)}
                      >
                        Activity
                      </Link>
                      <Link
                        className={`mobile-nav-link${pathname === "/services" ? " on" : ""}`}
                        role="menuitem"
                        href="/services"
                        onClick={() => setMenuOpen(false)}
                      >
                        Services
                      </Link>
                      <Link
                        className={`mobile-nav-link${pathname === "/agents" ? " on" : ""}`}
                        role="menuitem"
                        href="/agents"
                        onClick={() => setMenuOpen(false)}
                      >
                        Agents
                      </Link>
                      {billingEnabled && (
                        <Link role="menuitem" href="/billing" onClick={() => setMenuOpen(false)}>
                          Billing
                        </Link>
                      )}
                      <button type="button" role="menuitem" onClick={() => void signOut()}>
                        Sign out
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </header>
        <main className="app-main">{children}</main>
      </div>
    );
  }

  const onVault = pathname === "/vault" || pathname === "/vault/new" || pathname === "/vault/card";
  const onActivity = pathname === "/vault/activity";
  const onSettings = pathname === "/vault/settings";

  const resolvedVaultCount = vaultCount ?? fetchedVaultCount;
  const resolvedActivityCount = activityCount ?? fetchedActivityCount;

  const accountName =
    account?.display_name ??
    (account?.email !== null && account?.email !== undefined
      ? account.email.split("@")[0]
      : null);

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar} aria-label="Console navigation">
        <div className={styles.sidebarTop}>
          <Link className={styles.brand} href="/vault">
            <SquireMark size={21} />
            <span>trusty squire.</span>
          </Link>
          <button
            type="button"
            className={styles.mobileSignOut}
            onClick={() => void signOut()}
          >
            Sign out
          </button>
        </div>

        <nav className={styles.nav} aria-label="Console sections">
          <Link
            className={`${styles.navBtn}${onVault ? ` ${styles.navBtnActive}` : ""}`}
            href="/vault"
            aria-current={onVault ? "page" : undefined}
          >
            <span>Vault</span>
            {resolvedVaultCount !== undefined && (
              <span className={styles.navCount}>{resolvedVaultCount}</span>
            )}
          </Link>
          <Link
            className={`${styles.navBtn}${onActivity ? ` ${styles.navBtnActive}` : ""}`}
            href="/vault/activity"
            aria-current={onActivity ? "page" : undefined}
          >
            <span>Activity</span>
            {resolvedActivityCount !== undefined && (
              <span className={styles.navCount}>{resolvedActivityCount}</span>
            )}
          </Link>
          <Link
            className={`${styles.navBtn}${onSettings ? ` ${styles.navBtnActive}` : ""}`}
            href="/vault/settings"
            aria-current={onSettings ? "page" : undefined}
          >
            <span>Settings</span>
          </Link>
        </nav>

        <div className={styles.acctFoot}>
          {accountName !== null && <div className={styles.acctName}>{accountName}</div>}
          {account?.email !== null && account?.email !== undefined && (
            <div className={styles.acctSub}>{account.email}</div>
          )}
          <div className={styles.acctLinks}>
            <Link className={styles.acctLink} href="/agents" aria-current={pathname === "/agents" ? "page" : undefined}>
              Agents
            </Link>
            <Link className={styles.acctLink} href="/services">
              Services
            </Link>
            {billingEnabled && (
              <Link className={styles.acctLink} href="/billing" aria-current={pathname === "/billing" ? "page" : undefined}>
                Billing
              </Link>
            )}
          </div>
          <button type="button" className={styles.acctSignOut} onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </aside>

      <main className={styles.main}>
        {children}
        <footer className={styles.mobileFoot} aria-label="Account links">
          <div className={styles.acctLinks}>
            <Link className={styles.acctLink} href="/agents" aria-current={pathname === "/agents" ? "page" : undefined}>
              Agents
            </Link>
            <Link className={styles.acctLink} href="/services">
              Services
            </Link>
            {billingEnabled && (
              <Link className={styles.acctLink} href="/billing" aria-current={pathname === "/billing" ? "page" : undefined}>
                Billing
              </Link>
            )}
          </div>
          {account?.email !== null && account?.email !== undefined && (
            <span className={styles.acctSub}>{account.email}</span>
          )}
        </footer>
      </main>
    </div>
  );
}
