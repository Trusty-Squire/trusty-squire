"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppShell } from "../../components/AppShell";
import { ApiError, timeAgo } from "../../lib/api";
import {
  type ActivityItem,
  type AuditEvent,
  type ProxyDailyTotal,
  fetchAuditPage,
  fetchDailyPage,
  mergeActivity,
} from "../../lib/activity-feed";
import styles from "../console.module.css";

type EventFilter = "all" | "auth" | "payment";
type EventTone = "auth" | "payment" | "warn" | "err" | "neutral";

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

function statusSummary(breakdown: Record<string, number>): string | null {
  const parts = Object.entries(breakdown)
    .filter(([, n]) => typeof n === "number" && n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, n]) => `HTTP ${status} ×${n}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

// One row per host/requester/day of successful proxied calls.
function describeDaily(t: ProxyDailyTotal): ReturnType<typeof describeEvent> {
  const sub = [`${t.calls} ${t.calls === 1 ? "call" : "calls"}`];
  if (t.requester !== "") sub.push(t.requester);
  const statuses = statusSummary(t.status_breakdown ?? {});
  if (statuses !== null) sub.push(statuses);
  return {
    category: "auth",
    tone: "auth",
    label: "Used",
    detail: t.target_host !== "" ? t.target_host : refTail(t.reference),
    sub,
  };
}

function describeItem(i: ActivityItem): ReturnType<typeof describeEvent> {
  return i.kind === "event" ? describeEvent(i.event) : describeDaily(i.total);
}

function isPaymentItem(i: ActivityItem): boolean {
  return i.kind === "event" && isPaymentEvent(i.event);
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
  const [totals, setTotals] = useState<ProxyDailyTotal[]>([]);
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [dailyCursor, setDailyCursor] = useState<string | null>(null);
  const [filter, setFilter] = useState<EventFilter>("all");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [audit, daily] = await Promise.all([fetchAuditPage(), fetchDailyPage()]);
        if (cancelled) return;
        setEvents(audit.events);
        setAuditCursor(audit.next_before);
        setTotals(daily.totals);
        setDailyCursor(daily.next_before);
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
  }, [router]);

  // Advance whichever stream is holding the merged feed back (the one whose
  // oldest fetched row is newest); the other stream's rows past that point
  // are already buffered.
  const more = useCallback(async () => {
    if (auditCursor === null && dailyCursor === null) return;
    const advanceAudit =
      auditCursor !== null &&
      (dailyCursor === null || Date.parse(auditCursor) >= Date.parse(dailyCursor));
    setLoadingMore(true);
    try {
      if (advanceAudit) {
        const page = await fetchAuditPage(auditCursor);
        setEvents((prev) => [...(prev ?? []), ...page.events]);
        setAuditCursor(page.next_before);
      } else if (dailyCursor !== null) {
        const page = await fetchDailyPage(dailyCursor);
        setTotals((prev) => [...prev, ...page.totals]);
        setDailyCursor(page.next_before);
      }
    } catch {
      /* keep what we have */
    } finally {
      setLoadingMore(false);
    }
  }, [auditCursor, dailyCursor]);

  const items = events === null ? null : mergeActivity(events, totals, auditCursor, dailyCursor);
  const allItems = items ?? [];
  const hasMore = auditCursor !== null || dailyCursor !== null;
  const authCount = allItems.filter((i) => !isPaymentItem(i)).length;
  const payCount = allItems.filter((i) => isPaymentItem(i)).length;
  const visible = allItems.filter((i) => {
    if (filter === "all") return true;
    return filter === "payment" ? isPaymentItem(i) : !isPaymentItem(i);
  });

  return (
    <AppShell activityCount={items !== null ? items.length : undefined}>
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

      {items !== null && items.length === 0 && (
        <div className={styles.emptyBox}>
          <p className={styles.emptyCopy}>
            Nothing yet — activity shows up here as your squire stores, reveals, or spends.
          </p>
        </div>
      )}

      {items !== null && items.length > 0 && (
        <>
          <div className={styles.filterBar} role="group" aria-label="Filter activity events">
            <button
              type="button"
              className={`${styles.ftab}${filter === "all" ? ` ${styles.ftabActive}` : ""}`}
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              All ({items.length})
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
              {visible.map((item) => {
                const d = describeItem(item);
                return (
                  <div
                    className={styles.row}
                    key={item.key}
                    data-tone={d.tone}
                    data-kind={item.kind}
                  >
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
                        dateTime={item.at}
                        title={new Date(item.at).toLocaleString()}
                      >
                        {timeAgo(item.at)}
                      </time>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {hasMore && (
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
