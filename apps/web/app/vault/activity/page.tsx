"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppShell } from "../../components/AppShell";
import { ApiError, apiGet, timeAgo } from "../../lib/api";
import styles from "../console.module.css";

interface AuditEvent {
  id: string;
  type: string;
  emitted_at: string;
  reference?: string;
  requester?: string;
  purpose?: string;
  outcome?: string;
  service?: string;
  label?: string;
  target_host?: string;
  response_status?: number;
  brand?: string;
  last4?: string;
  merchant?: string;
  amount_cents?: number;
  currency?: string;
  payment_status?: string;
  item?: string;
  grant_id?: string;
}

type EventFilter = "all" | "auth" | "payment";
type EventTone = "auth" | "payment" | "warn" | "err" | "neutral";

const PAGE = 50;

function formatAmount(amountCents: number, currency: string): string {
  try {
    const minorDigits = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits;
    if (minorDigits === undefined) return `${currency} ${amountCents} minor units`;
    return `${currency} ${(amountCents / 10 ** minorDigits).toFixed(minorDigits)}`;
  } catch {
    return `${currency} ${amountCents} minor units`;
  }
}

function cardDetail(e: AuditEvent): string {
  const name = e.label ?? "card";
  return e.last4 !== undefined ? `${name} ··${e.last4}` : name;
}

function refTail(ref?: string): string {
  if (ref === undefined) return "—";
  const parts = ref.split("/");
  return parts[parts.length - 1] ?? ref;
}

function isPaymentEvent(e: AuditEvent): boolean {
  return (
    e.type === "vault.payment_executed" ||
    e.type === "vault.card_stored" ||
    e.type === "vault.card_deleted"
  );
}

function describeEvent(e: AuditEvent): {
  category: "auth" | "payment";
  tone: EventTone;
  label: string;
  detail: string;
  sub: string[];
} {
  const svc = e.service ?? refTail(e.reference);
  const meta: string[] = [];
  if (e.requester !== undefined) meta.push(e.requester);
  if (e.response_status !== undefined) meta.push(`HTTP ${e.response_status}`);

  switch (e.type) {
    case "vault.credential_stored":
      return {
        category: "auth",
        tone: "auth",
        label: "Stored",
        detail: svc,
        sub: meta.length > 0 ? meta : ["Stored in Squire Vault"],
      };
    case "vault.credential_rotated":
      return {
        category: "auth",
        tone: "auth",
        label: "Rotated",
        detail: svc,
        sub: meta.length > 0 ? meta : ["Fields replaced · Previous version invalidated"],
      };
    case "vault.credential_restored":
      return {
        category: "auth",
        tone: "auth",
        label: "Restored",
        detail: svc,
        sub: meta,
      };
    case "vault.credential_collapsed":
      return {
        category: "auth",
        tone: "neutral",
        label: "Merged",
        detail: `${svc} (dedup)`,
        sub: meta,
      };
    case "vault.credential_deleted":
      return e.purpose === "user:revoke_all"
        ? {
            category: "auth",
            tone: "err",
            label: "Revoked",
            detail: `${svc} (kill-switch)`,
            sub: meta,
          }
        : {
            category: "auth",
            tone: "warn",
            label: "Deleted",
            detail: svc,
            sub: meta,
          };
    case "vault.credential_retrieved": {
      const verb =
        e.purpose === "user:vault_reveal" || e.purpose === "reveal" ? "Revealed" : "Retrieved";
      if (e.outcome === "rate_limited") {
        return { category: "auth", tone: "err", label: "Rate-limited", detail: svc, sub: meta };
      }
      if (e.outcome === "missing_credential") {
        return {
          category: "auth",
          tone: "warn",
          label: "Retrieve (missing)",
          detail: svc,
          sub: meta,
        };
      }
      if (e.outcome === "stale_assertion") {
        return {
          category: "auth",
          tone: "warn",
          label: "Retrieve (stale)",
          detail: svc,
          sub: meta,
        };
      }
      return {
        category: "auth",
        tone: "auth",
        label: verb,
        detail: svc,
        sub:
          e.purpose === "reveal"
            ? ["Vouchflow Face ID verified · Audited via /v1/vault/fetch-approvals"]
            : meta,
      };
    }
    case "vault.proxy_executed":
      return {
        category: "auth",
        tone: "auth",
        label: "Used",
        detail: e.target_host ?? svc,
        sub: meta,
      };
    case "vault.proxy_rejected":
      return {
        category: "auth",
        tone: "err",
        label: "Blocked",
        detail: `${e.target_host ?? "off-allowlist host"} (not allowed)`,
        sub: meta,
      };
    case "vault.card_stored":
      return {
        category: "payment",
        tone: "payment",
        label: "Card added",
        detail: cardDetail(e),
        sub: meta,
      };
    case "vault.card_deleted":
      return {
        category: "payment",
        tone: "warn",
        label: "Card removed",
        detail: cardDetail(e),
        sub: meta,
      };
    case "vault.payment_executed": {
      const amount =
        e.amount_cents !== undefined && e.currency !== undefined
          ? e.amount_cents === 0 && e.item?.includes("total not readable") === true
            ? "total not readable"
            : formatAmount(e.amount_cents, e.currency)
          : null;
      const tail = e.last4 !== undefined ? ` ··${e.last4}` : "";
      const pendingManualCheck = e.payment_status === "payment_3ds_authenticated_pending_order";
      const placeOrderAttempted = e.payment_status === "payment_place_order_attempted";
      const declined =
        e.payment_status !== undefined &&
        /declin|fail|reject|outcome_unknown/i.test(e.payment_status);

      const tone: EventTone = placeOrderAttempted
        ? "neutral"
        : pendingManualCheck
          ? "warn"
          : declined
            ? "err"
            : "payment";
      const label = placeOrderAttempted
        ? "Place-order attempted"
        : pendingManualCheck
          ? "Payment pending — manual check required"
          : declined
            ? `Payment ${e.payment_status}`
            : "Payment";
      const detail = `${e.merchant ?? "unknown merchant"}${amount !== null ? ` — ${amount}` : ""}${tail}`;

      return {
        category: "payment",
        tone,
        label,
        detail,
        sub: meta,
      };
    }
    case "vault.grant_minted":
      return { category: "auth", tone: "auth", label: "Grant minted", detail: svc, sub: meta };
    case "vault.grant_revoked":
      return { category: "auth", tone: "warn", label: "Grant revoked", detail: svc, sub: meta };
    default:
      return {
        category: isPaymentEvent(e) ? "payment" : "auth",
        tone: "neutral",
        label: e.type.replace("vault.", ""),
        detail: svc,
        sub: meta,
      };
  }
}

function dotClass(tone: EventTone): string {
  switch (tone) {
    case "payment":
      return `${styles.evDot} ${styles.evPay}`;
    case "auth":
      return `${styles.evDot} ${styles.evAuth}`;
    case "warn":
      return `${styles.evDot} ${styles.evWarn}`;
    case "err":
      return `${styles.evDot} ${styles.evErr}`;
    default:
      return `${styles.evDot} ${styles.evNeutral}`;
  }
}

export default function ActivityPage() {
  const router = useRouter();
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filter, setFilter] = useState<EventFilter>("all");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchPage = useCallback(async (before?: string): Promise<void> => {
    const qs = new URLSearchParams({ limit: String(PAGE) });
    if (before !== undefined) qs.set("before", before);
    const res = await apiGet<{ events: AuditEvent[]; next_before: string | null }>(
      `/v1/vault/audit?${qs.toString()}`,
    );
    setEvents((prev) => (before === undefined ? res.events : [...(prev ?? []), ...res.events]));
    setCursor(res.next_before);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await fetchPage();
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/activity");
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load activity.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router, fetchPage]);

  const more = useCallback(async () => {
    if (cursor === null) return;
    setLoadingMore(true);
    try {
      await fetchPage(cursor);
    } catch {
      /* keep what we have */
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, fetchPage]);

  const allEvents = events ?? [];
  const authCount = allEvents.filter((e) => !isPaymentEvent(e)).length;
  const payCount = allEvents.filter((e) => isPaymentEvent(e)).length;
  const visible = allEvents.filter((e) => {
    if (filter === "all") return true;
    return filter === "payment" ? isPaymentEvent(e) : !isPaymentEvent(e);
  });

  return (
    <AppShell activityCount={events !== null ? events.length : undefined}>
      <div className={styles.pageHead}>
        <div>
          <h1 className={styles.pageTitle}>Activity</h1>
          <p className={styles.pageSub}>
            Every Squire Vault credential touch, reveal, rotation, and biometric payment approval.
            Non-secret metadata only.
          </p>
        </div>
        <div className={styles.headActions}>
          <a className={`${styles.btn} ${styles.btnSm}`} href="/v1/vault/export" download>
            Export JSON
          </a>
        </div>
      </div>

      {error !== null && (
        <div className={styles.stateBox}>
          <div className={styles.stateTitle}>Couldn&apos;t load activity</div>
          <p className={styles.stateSub}>{error}</p>
        </div>
      )}

      {error === null && events === null && (
        <div className={styles.stateBox}>
          <p className={styles.stateSub}>Loading…</p>
        </div>
      )}

      {events !== null && events.length === 0 && (
        <div className={styles.emptyBox}>
          <p className={styles.emptyCopy}>
            Nothing yet — activity shows up here as your squire stores, reveals, or spends.
          </p>
        </div>
      )}

      {events !== null && events.length > 0 && (
        <>
          <div className={styles.filterBar} role="group" aria-label="Filter activity events">
            <button
              type="button"
              className={`${styles.ftab}${filter === "all" ? ` ${styles.ftabActive}` : ""}`}
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              All ({events.length})
            </button>
            <button
              type="button"
              className={`${styles.ftab}${filter === "auth" ? ` ${styles.ftabActive}` : ""}`}
              aria-pressed={filter === "auth"}
              onClick={() => setFilter("auth")}
            >
              Auth ({authCount})
            </button>
            <button
              type="button"
              className={`${styles.ftab}${filter === "payment" ? ` ${styles.ftabActive}` : ""}`}
              aria-pressed={filter === "payment"}
              onClick={() => setFilter("payment")}
            >
              Payments ({payCount})
            </button>
          </div>

          {visible.length === 0 ? (
            <div className={styles.emptyBox}>
              <p className={styles.emptyCopy}>No matching events in this filter.</p>
            </div>
          ) : (
            <div className={styles.list}>
              {visible.map((e) => {
                const d = describeEvent(e);
                return (
                  <div className={styles.row} key={e.id} data-tone={d.tone}>
                    <div className={styles.rowMain}>
                      <span className={dotClass(d.tone)} data-dot-tone={d.tone} aria-hidden="true" />
                      <div className={styles.rowCopy}>
                        <div className={styles.rowTitle}>
                          <span>{d.label}</span>
                          <span
                            className={`${styles.tag} ${
                              d.category === "payment" ? styles.tagPay : styles.tagAuth
                            }`}
                          >
                            {d.category === "payment" ? "Payment" : "Auth"}
                          </span>
                        </div>
                        <div className={styles.rowSub}>
                          <span>{d.detail}</span>
                          {d.sub.length > 0 && (
                            <>
                              {" · "}
                              <span>{d.sub.join(" · ")}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className={styles.rowEnd}>
                      <time
                        className={styles.blockNote}
                        dateTime={e.emitted_at}
                        title={new Date(e.emitted_at).toLocaleString()}
                      >
                        {timeAgo(e.emitted_at)}
                      </time>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {cursor !== null && (
            <div className={styles.loadMoreWrap}>
              <button
                className={`${styles.btn} ${styles.btnSm}`}
                type="button"
                onClick={() => void more()}
                disabled={loadingMore}
              >
                {loadingMore ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </>
      )}
    </AppShell>
  );
}
