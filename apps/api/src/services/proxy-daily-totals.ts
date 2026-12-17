// Atomic PostgreSQL upsert for live proxy accounting.
// The conflict update locks only the matching daily key, so both API machines
// can count concurrently without a read/modify/write race.
import { VAULT_AUDIT_TYPES, type VaultAuditEventInput } from "@trusty-squire/vault";
import type { ApiPrismaClient } from "./api-prisma-client.js";

export interface ProxyDailyCall {
  account_id: string;
  reference: string;
  target_host: string;
  requester: string;
  grant_id: string;
  status: string;
  failureKind: string | null;
  bytes: number;
  at: Date;
}

export function proxyDailyCall(event: VaultAuditEventInput, at: Date): ProxyDailyCall {
  const { payload } = event;
  const status = payload.response_status;
  const statusKey =
    typeof status === "number" && Number.isInteger(status) ? String(status) : "unknown";
  let bucket = statusKey;
  let failureKind: string | null = null;
  // Keep the HTTP status on stream errors, while counting the error separately.
  // Historical totals contain only plain HTTP status keys.
  if (event.type === VAULT_AUDIT_TYPES.proxyRejected) {
    bucket = "rejected";
    failureKind = "rejected";
  } else if (typeof payload.proxy_error === "string") {
    bucket = `error:${statusKey}`;
    failureKind = `error:${payload.proxy_error_class ?? "unknown"}`;
  } else if (
    status === undefined ||
    !Number.isInteger(status) ||
    status < 200 ||
    status >= 300 ||
    (payload.outcome !== undefined && payload.outcome !== "success")
  ) {
    bucket = `failure:${statusKey}`;
    failureKind = bucket;
  }
  return {
    account_id: event.account_id,
    reference:
      typeof payload.reference === "string" && payload.reference ? payload.reference : "(unknown)",
    target_host:
      typeof payload.target_host === "string" && payload.target_host
        ? payload.target_host
        : "(unknown)",
    requester:
      typeof payload.requester === "string" && payload.requester ? payload.requester : "(unknown)",
    grant_id: typeof payload.grant_id === "string" ? payload.grant_id : "",
    status: bucket,
    failureKind,
    bytes:
      typeof payload.response_size === "number" && Number.isFinite(payload.response_size)
        ? Math.max(0, Math.trunc(payload.response_size))
        : 0,
    at,
  };
}

export async function incrementProxyDailyTotal(
  db: ApiPrismaClient,
  call: ProxyDailyCall,
): Promise<void> {
  await db.$executeRawUnsafe(
    `
    INSERT INTO "VaultProxyDailyTotal"
      (account_id, day, reference, target_host, requester, grant_id, calls,
       status_breakdown, total_bytes, first_at, last_at)
    VALUES ($1, $2::date, $3, $4, $5, $6, 1,
            jsonb_build_object($7::text, 1), $8::bigint, $9, $9)
    ON CONFLICT (account_id, day, reference, target_host, requester, grant_id)
    DO UPDATE SET
      calls = "VaultProxyDailyTotal".calls + 1,
      status_breakdown = jsonb_set(
        "VaultProxyDailyTotal".status_breakdown,
        ARRAY[$7::text],
        to_jsonb(COALESCE(("VaultProxyDailyTotal".status_breakdown ->> $7::text)::int, 0) + 1),
        true),
      total_bytes = "VaultProxyDailyTotal".total_bytes + EXCLUDED.total_bytes,
      first_at = LEAST("VaultProxyDailyTotal".first_at, EXCLUDED.first_at),
      last_at = GREATEST("VaultProxyDailyTotal".last_at, EXCLUDED.last_at)
  `,
    call.account_id,
    call.at.toISOString().slice(0, 10),
    call.reference,
    call.target_host,
    call.requester,
    call.grant_id,
    call.status,
    call.bytes,
    call.at,
  );
}
