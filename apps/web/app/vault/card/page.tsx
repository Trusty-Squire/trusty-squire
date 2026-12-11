"use client";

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
      </div>

      <div className={styles.formSurface}>
        <CardEntry onSaved={() => router.push("/vault")} />
      </div>
    </AppShell>
  );
}
