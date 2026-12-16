// Postgres-backed PairingTokenStore.
//
// 10-minute TTL, single-use claim. Expiry is enforced in code; a
// background sweep deletes rows older than ~1 hour as garbage
// collection.

import type { ApiPrismaClient } from "../services/api-prisma-client.js";
import {
  isCeremonyFinishHandoff,
  type ConsumedHandoffToken,
  type PairingStatus,
  type PairingTokenRecord,
  type PairingTokenStore,
} from "./pairing-token.js";

function isShareShortCodeUniqueError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as {
    code?: unknown;
    meta?: { code?: unknown };
    cause?: { code?: unknown };
  };
  return (
    candidate.code === "P2002" ||
    candidate.code === "23505" ||
    candidate.meta?.code === "23505" ||
    candidate.cause?.code === "23505"
  );
}

export class PrismaPairingTokenStore implements PairingTokenStore {
  constructor(private readonly prisma: ApiPrismaClient) {}

  async insert(record: PairingTokenRecord): Promise<void> {
    await this.prisma.pairingToken.create({
      data: {
        token: record.token,
        created_at: record.created_at,
        expires_at: record.expires_at,
        status: record.status,
        agent_identity: record.agent_identity,
        app_name: record.app_name ?? null,
        app_domain: record.app_domain ?? null,
        app_icon: record.app_icon ?? null,
        agent_session_raw_token: record.agent_session_raw_token,
        account_id: record.account_id,
        machine_token: record.machine_token,
        registry_enabled: record.registry_enabled,
        consent_operator_inbox_otp: record.consent_operator_inbox_otp,
        google_email: record.google_email,
        finished_at: record.finished_at,
        handoff_token: record.handoff_token ?? null,
        handoff_expires_at: record.handoff_expires_at ?? null,
        handoff_consumed_at: record.handoff_consumed_at ?? null,
        handoff_capability_hash: record.handoff_capability_hash ?? null,
        share_short_code: record.share_short_code ?? null,
        share_upstream_url: record.share_upstream_url ?? null,
      },
    });
  }

  async find(token: string): Promise<PairingTokenRecord | null> {
    const row = await this.prisma.pairingToken.findUnique({ where: { token } });
    return row === null ? null : this.toRecord(row);
  }

  async claim(
    token: string,
    accountId: string,
    rawAgentToken: string,
    now: Date,
    preferences: {
      registry_enabled?: boolean;
      consent_operator_inbox_otp?: boolean;
      google_email?: string | null;
    } = {},
  ): Promise<boolean> {
    // Race-safe claim: update only if status is still "pending" AND
    // not yet expired. updateMany returns count: 0 if either guard fires,
    // which we report as "claim failed" without throwing.
    const googleEmail =
      typeof preferences.google_email === "string" && preferences.google_email.trim().length > 0
        ? preferences.google_email.trim()
        : null;
    const result = await this.prisma.pairingToken.updateMany({
      where: { token, status: "pending", expires_at: { gt: now } } as Record<string, unknown>,
      data: {
        status: "claimed",
        account_id: accountId,
        agent_session_raw_token: rawAgentToken,
        registry_enabled: preferences.registry_enabled ?? null,
        consent_operator_inbox_otp: preferences.consent_operator_inbox_otp ?? null,
        google_email: googleEmail,
      },
    });
    return result.count > 0;
  }

  async deliverAndMarkUsed(token: string, now: Date): Promise<string | null> {
    // Atomic claim-then-deliver: only flip to "delivered" if status is
    // currently "claimed". updateMany doesn't return rows in Prisma, so
    // we read-then-conditionally-update.
    const row = await this.prisma.pairingToken.findUnique({ where: { token } });
    if (row === null) return null;
    if (now > row.expires_at && row.status !== "delivered") {
      await this.prisma.pairingToken.update({
        where: { token },
        data: { status: "expired" },
      });
      return null;
    }
    if (row.status !== "claimed") return null;
    const raw = row.agent_session_raw_token;
    await this.prisma.pairingToken.update({
      where: { token },
      data: { status: "delivered" },
    });
    return raw;
  }

  async markFinished(token: string, now: Date): Promise<boolean> {
    // Only the first Finish sets the time; a repeated press still succeeds
    // while within the install window.
    await this.prisma.pairingToken.updateMany({
      where: {
        token,
        status: { in: ["claimed", "delivered"] },
        expires_at: { gt: now },
        finished_at: null,
      } as Record<string, unknown>,
      data: { finished_at: now },
    });
    const row = await this.prisma.pairingToken.findUnique({ where: { token } });
    return row !== null && row.finished_at !== null && now <= row.expires_at;
  }

  async finishAndIssueHandoff(
    token: string,
    accountId: string,
    now: Date,
    handoffToken: string,
    handoffExpiresAt: Date,
  ): Promise<
    | { status: "ok"; account_id: string; handoff_token: string | null }
    | { status: "expired" }
    | { status: "not_claimed" }
    | { status: "forbidden" }
    | { status: "not_found" }
  > {
    // Single atomic update: publish finished_at and handoff_token together only
    // for the owning account while the install window is live so no poller can
    // ever observe finished=true before handoff_token is stored.
    await this.prisma.pairingToken.updateMany({
      where: {
        token,
        account_id: accountId,
        status: { in: ["claimed", "delivered"] },
        expires_at: { gt: now },
        finished_at: null,
      } as Record<string, unknown>,
      data: {
        finished_at: now,
        handoff_token: handoffToken,
        handoff_expires_at: handoffExpiresAt,
      },
    });
    const row = await this.prisma.pairingToken.findUnique({ where: { token } });
    if (row === null) return { status: "not_found" };
    if (now > row.expires_at) return { status: "expired" };
    if ((row.status !== "claimed" && row.status !== "delivered") || row.account_id === null) {
      return { status: "not_claimed" };
    }
    if (row.account_id !== accountId) return { status: "forbidden" };
    if (row.finished_at === null) return { status: "not_claimed" };
    const activeToken =
      row.handoff_token != null &&
      row.handoff_consumed_at == null &&
      row.handoff_expires_at != null &&
      now <= row.handoff_expires_at
        ? row.handoff_token
        : null;
    return { status: "ok", account_id: row.account_id, handoff_token: activeToken };
  }

  async issueHandoffToken(
    token: string,
    handoffToken: string,
    expiresAt: Date,
  ): Promise<string | null> {
    await this.prisma.pairingToken.updateMany({
      where: {
        token,
        status: { in: ["claimed", "delivered"] },
        handoff_token: null,
      } as Record<string, unknown>,
      data: {
        handoff_token: handoffToken,
        handoff_expires_at: expiresAt,
      },
    });
    const row = await this.prisma.pairingToken.findUnique({ where: { token } });
    return row?.handoff_token ?? null;
  }

  async consumeHandoffToken(
    handoffToken: string,
    now: Date,
  ): Promise<ConsumedHandoffToken | null> {
    if (this.prisma.pairingToken.findFirst === undefined) return null;
    const row = await this.prisma.pairingToken.findFirst({
      where: {
        handoff_token: handoffToken,
        handoff_consumed_at: null,
        handoff_expires_at: { gt: now },
      },
    });
    if (row === null || row.account_id === null) return null;
    const updated = await this.prisma.pairingToken.updateMany({
      where: {
        token: row.token,
        handoff_token: handoffToken,
        handoff_consumed_at: null,
        handoff_expires_at: { gt: now },
      } as Record<string, unknown>,
      data: { handoff_consumed_at: now },
    });
    if (updated.count === 0) return null;
    return {
      account_id: row.account_id,
      is_ceremony_finish: isCeremonyFinishHandoff(row),
      agent_identity: row.agent_identity ?? null,
      app_name: row.app_name ?? null,
      app_domain: row.app_domain ?? null,
      app_icon: row.app_icon ?? null,
    };
  }

  async setShareUrl(
    token: string,
    upstreamUrl: string,
    candidateShortCode: string,
    now: Date,
  ): Promise<
    | { status: "ok"; short_code: string }
    | { status: "not_found" }
    | { status: "expired" }
    | { status: "finished" }
    | { status: "short_code_taken" }
  > {
    // First, try refreshing an existing short code (tunnel recovery path)
    // without touching share_short_code.
    const refreshed = await this.prisma.pairingToken.updateMany({
      where: {
        token,
        expires_at: { gt: now },
        finished_at: null,
        share_short_code: { not: null },
      } as Record<string, unknown>,
      data: { share_upstream_url: upstreamUrl },
    });
    if (refreshed.count > 0) {
      const updated = await this.prisma.pairingToken.findUnique({ where: { token } });
      if (updated !== null && updated.share_short_code != null) {
        return { status: "ok", short_code: updated.share_short_code };
      }
    }

    // Rely on the DB partial unique index (`PairingToken_share_short_code_key`)
    // to reject concurrent duplicate short-code allocations atomically.
    try {
      await this.prisma.pairingToken.updateMany({
        where: {
          token,
          expires_at: { gt: now },
          finished_at: null,
          share_short_code: null,
        } as Record<string, unknown>,
        data: {
          share_short_code: candidateShortCode,
          share_upstream_url: upstreamUrl,
        },
      });
    } catch (error) {
      if (isShareShortCodeUniqueError(error)) {
        return { status: "short_code_taken" };
      }
      throw error;
    }

    const row = await this.prisma.pairingToken.findUnique({ where: { token } });
    if (row === null) return { status: "not_found" };
    if (now > row.expires_at) return { status: "expired" };
    if (row.finished_at !== null) return { status: "finished" };
    if (row.share_short_code != null && row.share_short_code.length > 0) {
      return { status: "ok", short_code: row.share_short_code };
    }
    return { status: "expired" };
  }

  async findByShareShortCode(shortCode: string): Promise<PairingTokenRecord | null> {
    if (this.prisma.pairingToken.findFirst === undefined) return null;
    const row = await this.prisma.pairingToken.findFirst({
      where: { share_short_code: shortCode },
    });
    return row === null ? null : this.toRecord(row);
  }

  // Background cleanup. Run from the retention cron; deletes rows
  // older than 1h regardless of status. (Delivered + expired records
  // have no further use; pending past expiry is already dead.)
  async sweepStale(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - 60 * 60 * 1000);
    const result = await this.prisma.pairingToken.deleteMany({
      where: { created_at: { lt: cutoff } } as Record<string, unknown>,
    });
    return result.count;
  }

  private toRecord(row: {
    token: string;
    created_at: Date;
    expires_at: Date;
    status: string;
    agent_identity: string | null;
    app_name?: string | null;
    app_domain?: string | null;
    app_icon?: string | null;
    agent_session_raw_token: string | null;
    account_id: string | null;
    machine_token: string | null;
    registry_enabled?: boolean | null;
    consent_operator_inbox_otp?: boolean | null;
    google_email?: string | null;
    finished_at?: Date | null;
    handoff_token?: string | null;
    handoff_expires_at?: Date | null;
    handoff_consumed_at?: Date | null;
    handoff_capability_hash?: string | null;
    share_short_code?: string | null;
    share_upstream_url?: string | null;
  }): PairingTokenRecord {
    return {
      token: row.token,
      created_at: row.created_at,
      expires_at: row.expires_at,
      status: row.status as PairingStatus,
      agent_identity: row.agent_identity,
      app_name: row.app_name ?? null,
      app_domain: row.app_domain ?? null,
      app_icon: row.app_icon ?? null,
      agent_session_raw_token: row.agent_session_raw_token,
      account_id: row.account_id,
      machine_token: row.machine_token,
      registry_enabled: row.registry_enabled ?? null,
      consent_operator_inbox_otp: row.consent_operator_inbox_otp ?? null,
      google_email: row.google_email ?? null,
      finished_at: row.finished_at ?? null,
      handoff_token: row.handoff_token ?? null,
      handoff_expires_at: row.handoff_expires_at ?? null,
      handoff_consumed_at: row.handoff_consumed_at ?? null,
      handoff_capability_hash: row.handoff_capability_hash ?? null,
      share_short_code: row.share_short_code ?? null,
      share_upstream_url: row.share_upstream_url ?? null,
    };
  }
}
