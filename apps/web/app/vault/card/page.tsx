"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { AppShell } from "../../components/AppShell";
import { CardEntry } from "../../components/CardEntry";
import styles from "../console.module.css";

// Add-only. Viewing, renaming, and deleting a saved card now live inline in
// the vault list's Wallet section — this page is just the add flow. The
// sensitive card entry, client-side storage encryption, and honest trust copy
// come from the shared CardEntry component (also used by the pay page's JIT
// add-card mode).
export default function CardPage() {
  const router = useRouter();
  return (
    <AppShell>
      <div className={styles.pageHead}>
        <div>
          <h1 className={styles.pageTitle}>Add card</h1>
          <p className={styles.pageSub}>Save a card so your agents can pay on your behalf.</p>
        </div>
        <div className={styles.headActions}>
          <Link className={`${styles.btn} ${styles.btnSm}`} href="/vault">
            Back to Vault
          </Link>
        </div>
      </div>

      <CardEntry onSaved={() => router.push("/vault")} />
    </AppShell>
  );
}
