// Activity feed: merges the individual audit trail (/v1/vault/audit) with
// the rolled-up daily successful proxy usage (/v1/vault/audit/daily).
// Successful proxy calls are stored only as daily totals, so without the
// second stream the feed shows nothing but lifecycle events and failures.

import { apiGet } from "./api";

export interface AuditEvent {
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

export interface ProxyDailyTotal {
  day: string;
  reference: string;
  target_host: string;
  requester: string;
  grant_id: string;
  calls: number;
  status_breakdown: Record<string, number>;
  total_bytes: number;
  first_at: string;
  last_at: string;
}

export type ActivityItem =
  | { kind: "event"; key: string; at: string; event: AuditEvent }
  | { kind: "daily"; key: string; at: string; total: ProxyDailyTotal };

export const ACTIVITY_PAGE = 50;

export interface AuditPage {
  events: AuditEvent[];
  next_before: string | null;
}

export interface DailyPage {
  totals: ProxyDailyTotal[];
  next_before: string | null;
}

export async function fetchAuditPage(before?: string): Promise<AuditPage> {
  const qs = new URLSearchParams({ limit: String(ACTIVITY_PAGE) });
  if (before !== undefined) qs.set("before", before);
  const res = await apiGet<AuditPage>(`/v1/vault/audit?${qs.toString()}`);
  return {
    events: Array.isArray(res?.events) ? res.events : [],
    next_before: res?.next_before ?? null,
  };
}

/** Throws ApiError on failure; callers decide how to degrade. */
export async function fetchDailyPage(before?: string): Promise<DailyPage> {
  const qs = new URLSearchParams({ limit: String(ACTIVITY_PAGE) });
  if (before !== undefined) qs.set("before", before);
  const res = await apiGet<DailyPage>(`/v1/vault/audit/daily?${qs.toString()}`);
  return {
    totals: Array.isArray(res?.totals) ? res.totals : [],
    next_before: res?.next_before ?? null,
  };
}

function dailyKey(t: ProxyDailyTotal): string {
  return `daily:${t.day}:${t.reference}:${t.target_host}:${t.requester}:${t.grant_id}`;
}

/** Merge every fetched row from both streams, newest first. */
export function mergeActivity(events: AuditEvent[], totals: ProxyDailyTotal[]): ActivityItem[] {
  const seen = new Set<string>();
  const items: ActivityItem[] = [];
  for (const event of events) {
    const key = `event:${event.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind: "event", key, at: event.emitted_at, event });
  }
  for (const total of totals) {
    const key = dailyKey(total);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind: "daily", key, at: total.last_at, total });
  }
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * First page of both streams for the nav badge. Daily totals are
 * best-effort here: any daily failure counts as no rollups.
 */
export async function fetchFirstActivity(): Promise<{ events: AuditEvent[]; totals: ProxyDailyTotal[] }> {
  const [audit, daily] = await Promise.all([
    fetchAuditPage(),
    fetchDailyPage().catch(() => ({ totals: [], next_before: null })),
  ]);
  return { events: audit.events, totals: daily.totals };
}
