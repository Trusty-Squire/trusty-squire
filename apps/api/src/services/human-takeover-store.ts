// Authenticated human-takeover attempt persistence (InMemory + Prisma).
//
// Stores short-lived takeover attempts backing `https://trustysquire.ai/t/<id>`
// so notifications never carry raw broker tunnel URLs, multi-instance Fly
// deploys share atomic dedupe and burst rate limits, tunnel restarts update the
// existing attempt in place, and redemption is strictly single-use and
// owner-authenticated.

import type { ApiPrismaClient } from "./api-prisma-client.js";

export interface HumanTakeoverAttemptRecord {
  id: string;
  account_id: string;
  broker_token_hash: string;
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
  broker_token_hash: string;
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

const REVOKED_TOMBSTONE_SERVICE = "__revoked_tombstone__";
const REVOKED_TOMBSTONE_TTL_MS = 30 * 60 * 1000;

export type ReserveTakeoverOutcome =
  | { readonly kind: "created"; readonly attempt: HumanTakeoverAttemptRecord }
  | { readonly kind: "coalesced"; readonly attempt: HumanTakeoverAttemptRecord }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "revoked" }
  | { readonly kind: "conflict" };

export interface ReserveTakeoverInput {
  readonly id: string;
  readonly accountId: string;
  readonly brokerTokenHash: string;
  readonly profileId: string;
  readonly sessionId: string;
  readonly registrableOrigin: string;
  readonly realOrigin: string;
  readonly service: string;
  readonly quotedReason: string | null;
  readonly upstreamTicketUrl: string;
  readonly expiresAt: Date;
  readonly now: Date;
  readonly dedupeWindowMs: number;
  readonly burstWindowMs: number;
  readonly burstCap: number;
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
  /**
   * Atomically check for an active coalesced attempt, enforce the per-account
   * burst cap, and insert a new attempt if neither tripped. Serializes
   * concurrent requests across processes/Fly instances in Postgres via a
   * transaction-scoped advisory lock keyed on the account.
   */
  reserveOrCoalesce(input: ReserveTakeoverInput): Promise<ReserveTakeoverOutcome>;
  updateUpstreamUrl(params: {
    id: string;
    accountId: string;
    brokerTokenHash: string;
    sessionId: string;
    upstreamTicketUrl: string;
    expiresAt?: Date;
    now: Date;
  }): Promise<boolean>;
  redeemOnce(params: {
    id: string;
    accountId: string;
    now: Date;
  }): Promise<HumanTakeoverAttemptRecord | null>;
  revoke(params: {
    id: string;
    accountId: string;
    brokerTokenHash: string;
    sessionId: string;
    now: Date;
  }): Promise<boolean>;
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

  private findActiveCoalescedSync(params: {
    accountId: string;
    profileId: string;
    registrableOrigin: string;
    now: Date;
    dedupeWindowMs: number;
  }): HumanTakeoverAttemptRecord | null {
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
    return best;
  }

  async findActiveCoalesced(params: {
    accountId: string;
    profileId: string;
    registrableOrigin: string;
    now: Date;
    dedupeWindowMs: number;
  }): Promise<HumanTakeoverAttemptRecord | null> {
    const best = this.findActiveCoalescedSync(params);
    return best === null ? null : { ...best };
  }

  private countRecentByAccountSync(accountId: string, since: Date): number {
    let count = 0;
    const sinceMs = since.getTime();
    for (const rec of this.records.values()) {
      if (
        rec.account_id === accountId &&
        rec.service !== REVOKED_TOMBSTONE_SERVICE &&
        rec.created_at.getTime() >= sinceMs
      ) {
        count += 1;
      }
    }
    return count;
  }

  async countRecentByAccount(accountId: string, since: Date): Promise<number> {
    return this.countRecentByAccountSync(accountId, since);
  }

  async reserveOrCoalesce(input: ReserveTakeoverInput): Promise<ReserveTakeoverOutcome> {
    // Synchronous single-turn check + count + insert: zero `await` points so
    // concurrent callers cannot race duplicates, exceed the burst limit, or
    // resurrect a pre-revoked attempt ID.
    const existingById = this.records.get(input.id);
    if (existingById !== undefined) {
      if (
        existingById.revoked_at !== null &&
        existingById.account_id === input.accountId &&
        existingById.broker_token_hash === input.brokerTokenHash &&
        existingById.session_id === input.sessionId
      ) {
        return { kind: "revoked" };
      }
      return { kind: "conflict" };
    }

    const existing = this.findActiveCoalescedSync({
      accountId: input.accountId,
      profileId: input.profileId,
      registrableOrigin: input.registrableOrigin,
      now: input.now,
      dedupeWindowMs: input.dedupeWindowMs,
    });
    if (existing !== null) {
      if (
        existing.broker_token_hash === input.brokerTokenHash &&
        existing.session_id === input.sessionId
      ) {
        existing.upstream_ticket_url = input.upstreamTicketUrl;
        existing.expires_at = input.expiresAt;
      }
      return { kind: "coalesced", attempt: { ...existing } };
    }

    const recentCount = this.countRecentByAccountSync(
      input.accountId,
      new Date(input.now.getTime() - input.burstWindowMs),
    );
    if (recentCount >= input.burstCap) {
      return { kind: "rate_limited" };
    }

    const rec: HumanTakeoverAttemptRecord = {
      id: input.id,
      account_id: input.accountId,
      broker_token_hash: input.brokerTokenHash,
      profile_id: input.profileId,
      session_id: input.sessionId,
      registrable_origin: input.registrableOrigin,
      real_origin: input.realOrigin,
      service: input.service,
      quoted_reason: input.quotedReason,
      upstream_ticket_url: input.upstreamTicketUrl,
      expires_at: input.expiresAt,
      redeemed_at: null,
      revoked_at: null,
      created_at: input.now,
    };
    this.records.set(rec.id, rec);
    return { kind: "created", attempt: { ...rec } };
  }

  async updateUpstreamUrl(params: {
    id: string;
    accountId: string;
    brokerTokenHash: string;
    sessionId: string;
    upstreamTicketUrl: string;
    expiresAt?: Date;
    now: Date;
  }): Promise<boolean> {
    const rec = this.records.get(params.id);
    if (
      rec === undefined ||
      rec.account_id !== params.accountId ||
      rec.broker_token_hash !== params.brokerTokenHash ||
      rec.session_id !== params.sessionId ||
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

  async revoke(params: {
    id: string;
    accountId: string;
    brokerTokenHash: string;
    sessionId: string;
    now: Date;
  }): Promise<boolean> {
    const rec = this.records.get(params.id);
    if (rec === undefined) {
      // Persist a revocation tombstone so a delayed registration with this
      // broker-generated attempt ID is atomically rejected instead of creating
      // a live link after handback.
      this.records.set(params.id, {
        id: params.id,
        account_id: params.accountId,
        broker_token_hash: params.brokerTokenHash,
        profile_id: "",
        session_id: params.sessionId,
        registrable_origin: "",
        real_origin: "",
        service: REVOKED_TOMBSTONE_SERVICE,
        quoted_reason: null,
        upstream_ticket_url: "",
        expires_at: new Date(params.now.getTime() + REVOKED_TOMBSTONE_TTL_MS),
        redeemed_at: null,
        revoked_at: params.now,
        created_at: params.now,
      });
      return true;
    }
    if (
      rec.account_id !== params.accountId ||
      rec.broker_token_hash !== params.brokerTokenHash ||
      rec.session_id !== params.sessionId ||
      rec.revoked_at !== null ||
      rec.redeemed_at !== null ||
      rec.expires_at.getTime() <= params.now.getTime()
    ) {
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
        broker_token_hash: input.broker_token_hash,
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
        service: { not: REVOKED_TOMBSTONE_SERVICE },
        created_at: { gte: since },
      },
    });
  }

  async reserveOrCoalesce(input: ReserveTakeoverInput): Promise<ReserveTakeoverOutcome> {
    return await this.prisma.$transaction(async (tx) => {
      // Serialize concurrent takeover reservations and pre-revocations for the
      // same account across all API instances so lookup + tombstone check +
      // burst count + insert is atomic. Wrap `pg_advisory_xact_lock` in a
      // `FROM` clause returning an `int4` column because Prisma `$queryRaw*`
      // cannot deserialize Postgres's `void` type.
      const lockKey = `human_takeover:${input.accountId}`;
      await tx.$queryRawUnsafe(
        `SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))`,
        lockKey,
      );

      // Check for an existing attempt or pre-revocation tombstone FIRST so a
      // delayed registration for an already-revoked broker-generated ID never
      // creates a live attempt, coalesces, or sends an email.
      const existingById = await tx.humanTakeoverAttempt.findUnique({
        where: { id: input.id },
      });
      if (existingById !== null) {
        if (
          existingById.revoked_at !== null &&
          existingById.account_id === input.accountId &&
          existingById.broker_token_hash === input.brokerTokenHash &&
          existingById.session_id === input.sessionId
        ) {
          return { kind: "revoked" as const };
        }
        return { kind: "conflict" as const };
      }

      const dedupeSince = new Date(input.now.getTime() - input.dedupeWindowMs);
      const existingRows = await tx.humanTakeoverAttempt.findMany({
        where: {
          account_id: input.accountId,
          profile_id: input.profileId,
          registrable_origin: input.registrableOrigin,
          revoked_at: null,
          redeemed_at: null,
          expires_at: { gt: input.now },
          created_at: { gte: dedupeSince },
        },
        orderBy: { created_at: "desc" },
        take: 1,
      });
      const existing = existingRows[0];
      if (existing !== undefined) {
        if (
          existing.broker_token_hash === input.brokerTokenHash &&
          existing.session_id === input.sessionId
        ) {
          await tx.humanTakeoverAttempt.updateMany({
            where: {
              id: existing.id,
              account_id: input.accountId,
              broker_token_hash: input.brokerTokenHash,
              session_id: input.sessionId,
              revoked_at: null,
              redeemed_at: null,
            },
            data: {
              upstream_ticket_url: input.upstreamTicketUrl,
              expires_at: input.expiresAt,
            },
          });
          return {
            kind: "coalesced" as const,
            attempt: {
              ...existing,
              upstream_ticket_url: input.upstreamTicketUrl,
              expires_at: input.expiresAt,
            },
          };
        }
        return { kind: "coalesced" as const, attempt: { ...existing } };
      }

      const recentCount = await tx.humanTakeoverAttempt.count({
        where: {
          account_id: input.accountId,
          service: { not: REVOKED_TOMBSTONE_SERVICE },
          created_at: { gte: new Date(input.now.getTime() - input.burstWindowMs) },
        },
      });
      if (recentCount >= input.burstCap) {
        return { kind: "rate_limited" as const };
      }

      const created = await tx.humanTakeoverAttempt.create({
        data: {
          id: input.id,
          account_id: input.accountId,
          broker_token_hash: input.brokerTokenHash,
          profile_id: input.profileId,
          session_id: input.sessionId,
          registrable_origin: input.registrableOrigin,
          real_origin: input.realOrigin,
          service: input.service,
          quoted_reason: input.quotedReason,
          upstream_ticket_url: input.upstreamTicketUrl,
          expires_at: input.expiresAt,
          created_at: input.now,
        },
      });
      return { kind: "created" as const, attempt: { ...created } };
    });
  }

  async updateUpstreamUrl(params: {
    id: string;
    accountId: string;
    brokerTokenHash: string;
    sessionId: string;
    upstreamTicketUrl: string;
    expiresAt?: Date;
    now: Date;
  }): Promise<boolean> {
    const updated = await this.prisma.humanTakeoverAttempt.updateMany({
      where: {
        id: params.id,
        account_id: params.accountId,
        broker_token_hash: params.brokerTokenHash,
        session_id: params.sessionId,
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

  async revoke(params: {
    id: string;
    accountId: string;
    brokerTokenHash: string;
    sessionId: string;
    now: Date;
  }): Promise<boolean> {
    return await this.prisma.$transaction(async (tx) => {
      // Serialize with `reserveOrCoalesce` under the same per-account advisory
      // lock so pre-revocation tombstones are strictly atomic with reservation.
      const lockKey = `human_takeover:${params.accountId}`;
      await tx.$queryRawUnsafe(
        `SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))`,
        lockKey,
      );
      const updated = await tx.humanTakeoverAttempt.updateMany({
        where: {
          id: params.id,
          account_id: params.accountId,
          broker_token_hash: params.brokerTokenHash,
          session_id: params.sessionId,
          revoked_at: null,
          redeemed_at: null,
          expires_at: { gt: params.now },
        },
        data: {
          revoked_at: params.now,
        },
      });
      if (updated.count > 0) return true;

      const existing = await tx.humanTakeoverAttempt.findUnique({
        where: { id: params.id },
      });
      if (existing !== null) {
        // Already revoked or owned by a different broker/session.
        return false;
      }

      // Persist a pre-revocation tombstone so a delayed registration carrying
      // this broker-generated ID cannot create a live attempt or send email.
      try {
        await tx.humanTakeoverAttempt.create({
          data: {
            id: params.id,
            account_id: params.accountId,
            broker_token_hash: params.brokerTokenHash,
            profile_id: "",
            session_id: params.sessionId,
            registrable_origin: "",
            real_origin: "",
            service: REVOKED_TOMBSTONE_SERVICE,
            quoted_reason: null,
            upstream_ticket_url: "",
            expires_at: new Date(params.now.getTime() + REVOKED_TOMBSTONE_TTL_MS),
            redeemed_at: null,
            revoked_at: params.now,
            created_at: params.now,
          },
        });
        return true;
      } catch (err: unknown) {
        // Unique constraint race across accounts — another record already owns this ID.
        if (typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002") {
          return false;
        }
        throw err;
      }
    });
  }

  async deleteExpired(now: Date): Promise<number> {
    const result = await this.prisma.humanTakeoverAttempt.deleteMany({
      where: { expires_at: { lte: now } },
    });
    return result.count;
  }
}
