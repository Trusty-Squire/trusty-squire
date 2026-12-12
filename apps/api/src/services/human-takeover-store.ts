// Authenticated human-takeover attempt persistence (InMemory + Prisma).
//
// Stores short-lived takeover attempts backing `https://trustysquire.ai/t/<id>`
// so notifications never carry raw broker tunnel URLs, multi-instance Fly
// deploys share dedupe and burst rate limits, tunnel restarts update the
// existing attempt in place, and redemption is strictly single-use and
// owner-authenticated.

import type { ApiPrismaClient } from "./api-prisma-client.js";

export interface HumanTakeoverAttemptRecord {
  id: string;
  account_id: string;
  profile_id: string;
  session_id: string;
  registrable_origin: string;
  real_origin: string;
  service: string;
  quoted_reason: string | null;
  upstream_ticket_url: string;
  expires_at: Date;
  redeemed_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export interface CreateHumanTakeoverAttemptInput {
  id: string;
  account_id: string;
  profile_id: string;
  session_id: string;
  registrable_origin: string;
  real_origin: string;
  service: string;
  quoted_reason: string | null;
  upstream_ticket_url: string;
  expires_at: Date;
  created_at: Date;
}

export interface HumanTakeoverStore {
  create(input: CreateHumanTakeoverAttemptInput): Promise<HumanTakeoverAttemptRecord>;
  findById(id: string): Promise<HumanTakeoverAttemptRecord | null>;
  findActiveCoalesced(params: {
    accountId: string;
    profileId: string;
    registrableOrigin: string;
    now: Date;
    dedupeWindowMs: number;
  }): Promise<HumanTakeoverAttemptRecord | null>;
  countRecentByAccount(accountId: string, since: Date): Promise<number>;
  updateUpstreamUrl(params: {
    id: string;
    accountId: string;
    upstreamTicketUrl: string;
    expiresAt?: Date;
    now: Date;
  }): Promise<boolean>;
  redeemOnce(params: {
    id: string;
    accountId: string;
    now: Date;
  }): Promise<HumanTakeoverAttemptRecord | null>;
  revoke(params: { id: string; accountId: string; now: Date }): Promise<boolean>;
  deleteExpired(now: Date): Promise<number>;
}

export class InMemoryHumanTakeoverStore implements HumanTakeoverStore {
  private readonly records = new Map<string, HumanTakeoverAttemptRecord>();

  async create(input: CreateHumanTakeoverAttemptInput): Promise<HumanTakeoverAttemptRecord> {
    const rec: HumanTakeoverAttemptRecord = {
      ...input,
      redeemed_at: null,
      revoked_at: null,
    };
    this.records.set(rec.id, rec);
    return { ...rec };
  }

  async findById(id: string): Promise<HumanTakeoverAttemptRecord | null> {
    const rec = this.records.get(id);
    return rec === undefined ? null : { ...rec };
  }

  async findActiveCoalesced(params: {
    accountId: string;
    profileId: string;
    registrableOrigin: string;
    now: Date;
    dedupeWindowMs: number;
  }): Promise<HumanTakeoverAttemptRecord | null> {
    const windowStartMs = params.now.getTime() - params.dedupeWindowMs;
    let best: HumanTakeoverAttemptRecord | null = null;
    for (const rec of this.records.values()) {
      if (
        rec.account_id === params.accountId &&
        rec.profile_id === params.profileId &&
        rec.registrable_origin === params.registrableOrigin &&
        rec.revoked_at === null &&
        rec.redeemed_at === null &&
        rec.expires_at.getTime() > params.now.getTime() &&
        rec.created_at.getTime() >= windowStartMs
      ) {
        if (best === null || rec.created_at.getTime() > best.created_at.getTime()) {
          best = rec;
        }
      }
    }
    return best === null ? null : { ...best };
  }

  async countRecentByAccount(accountId: string, since: Date): Promise<number> {
    let count = 0;
    const sinceMs = since.getTime();
    for (const rec of this.records.values()) {
      if (rec.account_id === accountId && rec.created_at.getTime() >= sinceMs) {
        count += 1;
      }
    }
    return count;
  }

  async updateUpstreamUrl(params: {
    id: string;
    accountId: string;
    upstreamTicketUrl: string;
    expiresAt?: Date;
    now: Date;
  }): Promise<boolean> {
    const rec = this.records.get(params.id);
    if (
      rec === undefined ||
      rec.account_id !== params.accountId ||
      rec.revoked_at !== null ||
      rec.redeemed_at !== null ||
      rec.expires_at.getTime() <= params.now.getTime()
    ) {
      return false;
    }
    rec.upstream_ticket_url = params.upstreamTicketUrl;
    if (params.expiresAt !== undefined) {
      rec.expires_at = params.expiresAt;
    }
    return true;
  }

  async redeemOnce(params: {
    id: string;
    accountId: string;
    now: Date;
  }): Promise<HumanTakeoverAttemptRecord | null> {
    const rec = this.records.get(params.id);
    if (
      rec === undefined ||
      rec.account_id !== params.accountId ||
      rec.revoked_at !== null ||
      rec.redeemed_at !== null ||
      rec.expires_at.getTime() <= params.now.getTime()
    ) {
      return null;
    }
    rec.redeemed_at = params.now;
    return { ...rec };
  }

  async revoke(params: { id: string; accountId: string; now: Date }): Promise<boolean> {
    const rec = this.records.get(params.id);
    if (rec === undefined || rec.account_id !== params.accountId || rec.revoked_at !== null) {
      return false;
    }
    rec.revoked_at = params.now;
    return true;
  }

  async deleteExpired(now: Date): Promise<number> {
    let removed = 0;
    const nowMs = now.getTime();
    for (const [id, rec] of this.records.entries()) {
      if (rec.expires_at.getTime() <= nowMs) {
        this.records.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

export class PrismaHumanTakeoverStore implements HumanTakeoverStore {
  constructor(private readonly prisma: ApiPrismaClient) {}

  async create(input: CreateHumanTakeoverAttemptInput): Promise<HumanTakeoverAttemptRecord> {
    const row = await this.prisma.humanTakeoverAttempt.create({
      data: {
        id: input.id,
        account_id: input.account_id,
        profile_id: input.profile_id,
        session_id: input.session_id,
        registrable_origin: input.registrable_origin,
        real_origin: input.real_origin,
        service: input.service,
        quoted_reason: input.quoted_reason,
        upstream_ticket_url: input.upstream_ticket_url,
        expires_at: input.expires_at,
        created_at: input.created_at,
      },
    });
    return { ...row };
  }

  async findById(id: string): Promise<HumanTakeoverAttemptRecord | null> {
    const row = await this.prisma.humanTakeoverAttempt.findUnique({ where: { id } });
    return row === null ? null : { ...row };
  }

  async findActiveCoalesced(params: {
    accountId: string;
    profileId: string;
    registrableOrigin: string;
    now: Date;
    dedupeWindowMs: number;
  }): Promise<HumanTakeoverAttemptRecord | null> {
    const since = new Date(params.now.getTime() - params.dedupeWindowMs);
    const rows = await this.prisma.humanTakeoverAttempt.findMany({
      where: {
        account_id: params.accountId,
        profile_id: params.profileId,
        registrable_origin: params.registrableOrigin,
        revoked_at: null,
        redeemed_at: null,
        expires_at: { gt: params.now },
        created_at: { gte: since },
      },
      orderBy: { created_at: "desc" },
      take: 1,
    });
    return rows[0] === undefined ? null : { ...rows[0] };
  }

  async countRecentByAccount(accountId: string, since: Date): Promise<number> {
    return await this.prisma.humanTakeoverAttempt.count({
      where: {
        account_id: accountId,
        created_at: { gte: since },
      },
    });
  }

  async updateUpstreamUrl(params: {
    id: string;
    accountId: string;
    upstreamTicketUrl: string;
    expiresAt?: Date;
    now: Date;
  }): Promise<boolean> {
    const updated = await this.prisma.humanTakeoverAttempt.updateMany({
      where: {
        id: params.id,
        account_id: params.accountId,
        revoked_at: null,
        redeemed_at: null,
        expires_at: { gt: params.now },
      },
      data: {
        upstream_ticket_url: params.upstreamTicketUrl,
        ...(params.expiresAt !== undefined ? { expires_at: params.expiresAt } : {}),
      },
    });
    return updated.count > 0;
  }

  async redeemOnce(params: {
    id: string;
    accountId: string;
    now: Date;
  }): Promise<HumanTakeoverAttemptRecord | null> {
    const updated = await this.prisma.humanTakeoverAttempt.updateMany({
      where: {
        id: params.id,
        account_id: params.accountId,
        revoked_at: null,
        redeemed_at: null,
        expires_at: { gt: params.now },
      },
      data: {
        redeemed_at: params.now,
      },
    });
    if (updated.count === 0) return null;
    const row = await this.prisma.humanTakeoverAttempt.findUnique({ where: { id: params.id } });
    return row === null ? null : { ...row };
  }

  async revoke(params: { id: string; accountId: string; now: Date }): Promise<boolean> {
    const updated = await this.prisma.humanTakeoverAttempt.updateMany({
      where: {
        id: params.id,
        account_id: params.accountId,
        revoked_at: null,
      },
      data: {
        revoked_at: params.now,
      },
    });
    return updated.count > 0;
  }

  async deleteExpired(now: Date): Promise<number> {
    const result = await this.prisma.humanTakeoverAttempt.deleteMany({
      where: { expires_at: { lte: now } },
    });
    return result.count;
  }
}
