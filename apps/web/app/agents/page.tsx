"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppShell } from "../components/AppShell";
import { ApiError, apiGet, apiPost, timeAgo } from "../lib/api";
import styles from "../vault/console.module.css";

type AgentStatus = "active" | "expired" | "revoked";

interface Session {
  id: string;
  agent_identity: string | null;
  agent_version: string | null;
  issued_at: string;
  last_used_at: string | null;
  status: AgentStatus;
}

export default function AgentsPage() {
  const router = useRouter();
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiGet<{ sessions: Session[] }>("/v1/mcp/sessions");
        if (!cancelled) setSessions(res.sessions);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/agents");
          return;
        }
        setError(
          err instanceof Error ? err.message : "Failed to load connected agents.",
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const revoke = useCallback(async (id: string) => {
    await apiPost(`/v1/mcp/sessions/${id}/revoke`);
    setSessions(
      (prev) =>
        prev?.map((s) => (s.id === id ? { ...s, status: "revoked" } : s)) ??
        prev,
    );
  }, []);

  return (
    <AppShell>
      <div className={styles.pageHead}>
        <div>
          <h1 className={styles.pageTitle}>Connected agents</h1>
          <p className={styles.pageSub}>CLIs paired to your account.</p>
        </div>
        {sessions !== null && (
          <span className={styles.pageCount}>{sessions.length} paired</span>
        )}
      </div>

      {error !== null && (
        <div className={`${styles.inlineAlert} ${styles.pageNotice}`} role="alert">
          <p>Couldn&apos;t load your agents. {error}</p>
        </div>
      )}

      {error === null && sessions === null && (
        <p className={styles.stateSub} role="status">Loading agents…</p>
      )}

      {sessions !== null && sessions.length === 0 && (
        <div className={styles.stateBox}>
          <h2 className={styles.stateTitle}>No agents paired</h2>
          <p className={styles.stateSub}>
            Run <code className={styles.codeInline}>npx @trusty-squire/mcp connect</code> in your terminal to
            connect a coding agent to this account.
          </p>
        </div>
      )}

      {sessions !== null && sessions.length > 0 && (
        <div className={styles.list}>
          {sessions.map((session) => (
            <AgentRow key={session.id} session={session} onRevoke={revoke} />
          ))}
        </div>
      )}
    </AppShell>
  );
}

function AgentRow({
  session,
  onRevoke,
}: {
  session: Session;
  onRevoke: (id: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  const revoke = useCallback(async () => {
    setBusy(true);
    try {
      await onRevoke(session.id);
    } catch {
      /* leave the row as-is on failure */
    } finally {
      setBusy(false);
    }
  }, [onRevoke, session.id]);

  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <span className={styles.icoSvg}><TerminalGlyph /></span>
        <div className={styles.rowCopy}>
          <div className={styles.rowTitle}>
            <span>{session.agent_identity ?? "Coding agent"}</span>
            <span className={`${styles.tag} ${styles.tagMuted}`}>{session.status}</span>
          </div>
          <div className={styles.rowSub}>
            {session.agent_version !== null && <span>v{session.agent_version}</span>}
            {session.agent_version !== null && session.last_used_at !== null && " · "}
            {session.last_used_at !== null && <span>Last used {timeAgo(session.last_used_at)}</span>}
          </div>
        </div>
      </div>
      {session.status === "active" && (
        <div className={styles.rowEnd}>
          <button
            className={`${styles.btn} ${styles.btnSm} ${styles.btnDanger}`}
            type="button"
            onClick={revoke}
            disabled={busy}
          >
            {busy ? "Revoking…" : "Revoke"}
          </button>
        </div>
      )}
    </div>
  );
}

function TerminalGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 7l4 4-4 4" />
      <path d="M12 16h7" />
    </svg>
  );
}
