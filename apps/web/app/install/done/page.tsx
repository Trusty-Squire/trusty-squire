// /install/done — the install wizard's standalone success view.
//
// The wizard lands here after Finish, once it has recorded Finish on the
// server; the broker reads that record, not this page, to close the window.
//
// The page also stands alone as a normal success view for users who
// hit it directly (e.g. via browser history): a friendly confirmation
// + a link to the vault.

import Link from "next/link";
import { SquireMark } from "../../components/SquireMark";
import styles from "../../daylight.module.css";

export default function InstallDonePage() {
  return (
    <main className={`${styles.daylight} ${styles.installWrap}`}>
      <div className={styles.installCard}>
        <div className={styles.installBrand}>
          <span className={styles.brand}>
            <SquireMark size={24} />
            <span>trusty squire.</span>
          </span>
        </div>
        <h1 className={styles.installTitle}>
          <span className={styles.doneBadge} aria-hidden="true">
            <svg
              width={15}
              height={15}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.2}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
            </svg>
          </span>
          <span>Connected</span>
        </h1>
        <p className={styles.installSub}>
          Your CLI is connected. Head back to your terminal — or open your vault.
        </p>
        <div className={styles.doneActions}>
          <Link className={`${styles.btn} ${styles.btnInk}`} href="/vault">
            Open your vault
          </Link>
        </div>
      </div>
    </main>
  );
}
