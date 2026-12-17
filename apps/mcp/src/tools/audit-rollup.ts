// Read-side shaping for the vault audit ledger.
//
// Proxy calls increment daily counters. Security events and representative
// proxy failures stay visible in the ledger alongside historical proxy rows.
//
//   - routine egress   -> per (reference x host x UTC day) rollups
//   - lifecycle events -> kept as individual ledger rows (the default view)
//   - anomalies        -> pulled back OUT of the aggregate and marked, so a 429
//                         or a rejected call is never hidden by a rollup
//
// New proxy rows carry their grant id directly. Historical rows remain
// readable and use the prior credential-within-grant-lifetime fallback.

import type { AppAccessGrantSummary } from "@trusty-squire/sdk";

export interface AuditEvent {
  id: string;
  type: string;
  emitted_at: string;
  [key: string]: unknown;
}

export interface DailyTotal {
  day: string;
  reference: string;
  target_host: string;
  requester: string;
  grant_id: string;
  calls: number;
  status_breakdown: Record<string, number>;
  anomaly_count?: number;
  error_count?: number;
  rejected_count?: number;
  total_bytes: number;
  first_at: string;
  last_at: string;
}

type GrantLifecycle = Pick<AppAccessGrantSummary, "expires_at" | "status">;

export interface EgressGrantSummary extends Partial<GrantLifecycle> {
  grant_id: string;
  label?: string | null;
  credential_ref: string;
  created_at: string;
  revoked_at: string | null;
  rate_limit_per_hour?: number | null;
  spend_cap_usd?: number | null;
}

export interface RollupKey {
  reference: string;
  target_host: string;
  from: string;
  to: string;
  daily?: true;
}

export interface EgressRollup extends RollupKey {
  // Opaque handle a caller feeds back as `expand` for daily totals or calls.
  id: string;
  count: number;
  // e.g. { "200": 243, "429": 2 } — every call in the window, anomalies
  // included, so the totals are true totals and not "the successful ones".
  status_breakdown: Record<string, number>;
  error_count: number;
  anomaly_count: number;
  total_bytes: number;
  grants: Array<GrantLifecycle & { grant_id: string; label?: string }>;
}

export interface GrantTotals extends GrantLifecycle {
  grant_id: string;
  credential_ref: string;
  calls: number;
  total_bytes: number;
  last_used_at: string | null;
  status_breakdown: Record<string, number>;
  anomaly_count: number;
  revoked_at: string | null;
  rate_limit_per_hour?: number | null;
  spend_cap_usd?: number | null;
}

// The write side records `vault.proxy_executed`; some callers and fixtures use
// the bare kind. Normalize so classification never depends on the prefix.
export function normalizeAuditType(type: string): string {
  return type.startsWith("vault.") ? type.slice("vault.".length) : type;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function hasStructuredAttribution(event: AuditEvent): boolean {
  const value = event.attribution;
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<string, unknown>).caller_missing !== true
  );
}

/** Why this row is actionable, or null when it is routine. */
export function anomalyReason(event: AuditEvent): string | null {
  const kind = normalizeAuditType(event.type);
  if (kind === "proxy_rejected") return "proxy_rejected";
  const outcome = str(event.outcome);
  if (outcome !== null && outcome !== "success") return `outcome_${outcome}`;
  if (kind === "proxy_executed") {
    if (typeof event.proxy_error === "string") return "proxy_error";
    const status = num(event.response_status);
    // Historical redirects were treated as routine. New proxy rows sample
    // any non-2xx response.
    if (status === null) return "unknown_status";
    if (status === 429) return "rate_limited";
    if (status < 200 || status >= (event.proxy_counted_in_daily === true ? 300 : 400)) {
      return `http_${status}`;
    }
  }
  const paymentStatus = str(event.payment_status);
  if (
    paymentStatus !== null &&
    !/^(approval_pending|approved|succeeded|success|captured|merchant_order_confirmed)$/i.test(
      paymentStatus,
    )
  ) {
    return `payment_${paymentStatus.toLowerCase()}`;
  }
  return null;
}

/** proxy_executed rows are the high-volume class the rollups collapse. */
export function isEgressCall(event: AuditEvent): boolean {
  return normalizeAuditType(event.type) === "proxy_executed";
}

export function isUnrolledEgressCall(event: AuditEvent): boolean {
  return isEgressCall(event) && event.proxy_counted_in_daily !== true;
}

const ROLLUP_PREFIX = "rollup_";
const DAILY_PREFIX = "daily_";

export function encodeRollupId(key: RollupKey): string {
  const packed = JSON.stringify([key.reference, key.target_host, key.from, key.to]);
  return ROLLUP_PREFIX + Buffer.from(packed, "utf8").toString("base64url");
}

export function encodeDailyRollupId(key: RollupKey): string {
  return DAILY_PREFIX + encodeRollupId(key).slice(ROLLUP_PREFIX.length);
}

export function decodeRollupId(id: string): RollupKey | null {
  const daily = id.startsWith(DAILY_PREFIX);
  if (!daily && !id.startsWith(ROLLUP_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(
        id.slice(daily ? DAILY_PREFIX.length : ROLLUP_PREFIX.length),
        "base64url",
      ).toString("utf8"),
    );
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [reference, target_host, from, to] = parsed;
    if (
      typeof reference !== "string" ||
      typeof target_host !== "string" ||
      typeof from !== "string" ||
      typeof to !== "string"
    ) {
      return null;
    }
    return { reference, target_host, from, to, ...(daily ? { daily: true as const } : {}) };
  } catch {
    return null;
  }
}

function ms(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function grantLifecycle(grant: EgressGrantSummary, now: number): GrantLifecycle {
  const expires_at = grant.expires_at ?? null;
  // Older API responses do not include a status or expiry.
  let status = grant.status;
  if (status === undefined) {
    if (grant.revoked_at !== null) status = "revoked";
    else if (expires_at !== null && ms(expires_at) <= now) status = "expired";
    else status = "active";
  }
  return { expires_at, status };
}

function describeGrant(grant: EgressGrantSummary, now: number, labels?: Map<string, string>) {
  const label = grant.label ?? labels?.get(grant.grant_id);
  return {
    grant_id: grant.grant_id,
    ...grantLifecycle(grant, now),
    ...(label !== undefined ? { label } : {}),
  };
}

function matchesGrantLifetime(
  grant: EgressGrantSummary,
  from: number,
  to: number,
): boolean {
  // Untagged daily totals cannot be split at expiry. Attribute them only if
  // every recorded call precedes expiry.
  return (
    ms(grant.created_at) <= to &&
    (grant.revoked_at === null || ms(grant.revoked_at) >= from) &&
    (grant.expires_at == null || ms(grant.expires_at) > to)
  );
}

function bump(into: Record<string, number>, key: string): void {
  into[key] = (into[key] ?? 0) + 1;
}

/**
 * Cluster egress calls by (reference x target host), splitting a cluster
 * whenever the gap between adjacent calls exceeds `windowMinutes`. A burst
 * stays one row; a call an hour later starts a new one, so the window a rollup
 * reports is a real burst rather than an arbitrary clock bucket.
 *
 * `events` is newest-first (the ledger's own order); the returned rollups keep
 * that order.
 */
export function buildEgressRollups(
  events: readonly AuditEvent[],
  options: {
    windowMinutes: number;
    grants?: readonly EgressGrantSummary[];
    labels?: Map<string, string>;
    dailyTotals?: readonly DailyTotal[];
  },
): EgressRollup[] {
  const gapMs = options.windowMinutes * 60_000;
  const now = Date.now();
  const clusters = new Map<string, AuditEvent[][]>();
  for (const event of events) {
    if (!isUnrolledEgressCall(event)) continue;
    const reference = str(event.reference) ?? "(unknown)";
    const host = str(event.target_host) ?? "(unknown)";
    const key = `${reference}\0${host}`;
    const groups = clusters.get(key) ?? [];
    const open = groups[groups.length - 1];
    // Newest-first input: an event joins the open cluster while it is within
    // the gap of that cluster's oldest member so far.
    const openOldest = open?.[open.length - 1];
    if (
      open !== undefined &&
      openOldest !== undefined &&
      ms(openOldest.emitted_at) - ms(event.emitted_at) <= gapMs
    ) {
      open.push(event);
    } else {
      groups.push([event]);
    }
    clusters.set(key, groups);
  }

  const rollups: EgressRollup[] = [];
  for (const groups of clusters.values()) {
    for (const group of groups) {
      const newest = group[0];
      const oldest = group[group.length - 1];
      if (newest === undefined || oldest === undefined) continue;
      const reference = str(newest.reference) ?? "(unknown)";
      const target_host = str(newest.target_host) ?? "(unknown)";
      const statuses: Record<string, number> = {};
      let bytes = 0;
      let errors = 0;
      let anomalies = 0;
      for (const event of group) {
        const status = num(event.response_status);
        bump(statuses, status === null ? "unknown" : String(status));
        bytes += num(event.response_size) ?? 0;
        if (typeof event.proxy_error === "string") errors += 1;
        if (anomalyReason(event) !== null) anomalies += 1;
      }
      const key: RollupKey = {
        reference,
        target_host,
        from: oldest.emitted_at,
        to: newest.emitted_at,
      };
      const exactGrantIds = new Set(
        group.map((event) => str(event.grant_id)).filter((id): id is string => id !== null),
      );
      const legacyTimes = group
        .filter((event) => str(event.grant_id) === null && !hasStructuredAttribution(event))
        .map((event) => ms(event.emitted_at));
      const matchingGrants = (options.grants ?? []).filter(
        (grant) =>
          exactGrantIds.has(grant.grant_id) ||
          (grant.credential_ref === reference &&
            legacyTimes.some((at) => matchesGrantLifetime(grant, at, at))),
      );
      rollups.push({
        ...key,
        id: encodeRollupId(key),
        count: group.length,
        status_breakdown: statuses,
        error_count: errors,
        anomaly_count: anomalies,
        total_bytes: bytes,
        grants: matchingGrants.map((grant) => describeGrant(grant, now, options.labels)),
      });
    }
  }
  const dailyGroups = new Map<string, DailyTotal[]>();
  for (const total of options.dailyTotals ?? []) {
    if (total.calls === 0) continue;
    const key = JSON.stringify([total.day, total.reference, total.target_host]);
    const group = dailyGroups.get(key) ?? [];
    group.push(total);
    dailyGroups.set(key, group);
  }
  for (const group of dailyGroups.values()) {
    const first = group[0]!;
    const from = group.reduce((v, t) => (ms(t.first_at) < ms(v) ? t.first_at : v), first.first_at);
    const to = group.reduce((v, t) => (ms(t.last_at) > ms(v) ? t.last_at : v), first.last_at);
    const key = { reference: first.reference, target_host: first.target_host, from, to };
    const statuses: Record<string, number> = {};
    for (const total of group)
      for (const [status, count] of Object.entries(total.status_breakdown)) {
        statuses[status] = (statuses[status] ?? 0) + count;
      }
    const ids = new Set(group.map((t) => t.grant_id).filter(Boolean));
    const legacyTotals = group.filter((total) => total.grant_id === "");
    const grants = (options.grants ?? []).filter(
      (grant) =>
        ids.has(grant.grant_id) ||
        (grant.credential_ref === first.reference &&
          legacyTotals.some((total) =>
            matchesGrantLifetime(grant, ms(total.first_at), ms(total.last_at)),
          )),
    );
    rollups.push({
      ...key,
      id: encodeDailyRollupId(key),
      count: group.reduce((n, t) => n + t.calls, 0),
      status_breakdown: statuses,
      total_bytes: group.reduce((n, t) => n + t.total_bytes, 0),
      error_count: group.reduce((n, t) => n + (t.error_count ?? 0), 0),
      anomaly_count: group.reduce((n, t) => n + (t.anomaly_count ?? 0), 0),
      grants: grants.map((grant) => describeGrant(grant, now, options.labels)),
    });
  }
  rollups.sort((a, b) => ms(b.to) - ms(a.to));
  return rollups;
}

/**
 * Rolling per-grant totals so a human never sums rows by hand.
 *
 * New rows match the exact grant id. Rows written before provenance existed
 * retain the credential/lifetime fallback so historical totals stay readable.
 */
export function buildGrantTotals(
  events: readonly AuditEvent[],
  grants: readonly EgressGrantSummary[],
  dailyTotals: readonly DailyTotal[] = [],
): GrantTotals[] {
  const now = Date.now();
  return (
    grants
      .map((grant) => {
        const statuses: Record<string, number> = {};
        let calls = 0;
        let bytes = 0;
        let anomalies = 0;
        let lastUsed: string | null = null;
        for (const event of events) {
          if (!isUnrolledEgressCall(event)) continue;
          const eventGrantId = str(event.grant_id);
          if (eventGrantId !== null && eventGrantId !== grant.grant_id) continue;
          if (eventGrantId === null && hasStructuredAttribution(event)) continue;
          if (str(event.reference) !== grant.credential_ref) continue;
          const at = ms(event.emitted_at);
          if (eventGrantId === null && !matchesGrantLifetime(grant, at, at)) continue;
          calls += 1;
          bytes += num(event.response_size) ?? 0;
          const status = num(event.response_status);
          bump(statuses, status === null ? "unknown" : String(status));
          if (anomalyReason(event) !== null) anomalies += 1;
          if (lastUsed === null || at > ms(lastUsed)) lastUsed = event.emitted_at;
        }
        for (const total of dailyTotals) {
          if (total.calls === 0 || total.reference !== grant.credential_ref) continue;
          if (
            total.grant_id !== grant.grant_id &&
            !(
              total.grant_id === "" &&
              matchesGrantLifetime(grant, ms(total.first_at), ms(total.last_at))
            )
          )
            continue;
          calls += total.calls;
          anomalies += total.anomaly_count ?? 0;
          bytes += total.total_bytes;
          for (const [status, count] of Object.entries(total.status_breakdown)) {
            statuses[status] = (statuses[status] ?? 0) + count;
          }
          if (lastUsed === null || ms(total.last_at) > ms(lastUsed)) lastUsed = total.last_at;
        }
        return {
          grant_id: grant.grant_id,
          credential_ref: grant.credential_ref,
          calls,
          total_bytes: bytes,
          last_used_at: lastUsed,
          status_breakdown: statuses,
          anomaly_count: anomalies,
          revoked_at: grant.revoked_at,
          ...grantLifecycle(grant, now),
          ...(grant.rate_limit_per_hour !== undefined
            ? { rate_limit_per_hour: grant.rate_limit_per_hour }
            : {}),
          ...(grant.spend_cap_usd !== undefined ? { spend_cap_usd: grant.spend_cap_usd } : {}),
        };
      })
      .filter((t) => t.calls > 0 || t.status === "active")
  );
}

/** Grant labels recorded on the grant_minted lifecycle event, when in scan. */
export function grantLabels(events: readonly AuditEvent[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const event of events) {
    if (normalizeAuditType(event.type) !== "grant_minted") continue;
    const id = str(event.grant_id);
    const label = str(event.label) ?? str(event.service);
    if (id !== null && label !== null && !labels.has(id)) labels.set(id, label);
  }
  return labels;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeStatuses(breakdown: Record<string, number>): string {
  return Object.entries(breakdown)
    .sort((a, b) => b[1] - a[1])
    .map(([status, count]) => `${count}x${status}`)
    .join(" / ");
}
