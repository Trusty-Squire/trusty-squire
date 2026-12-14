import { createRegistryPrismaClient, type RegistryPrismaClient } from "./registry-prisma-client.js";
import {
  failureLimit,
  hourlyLimit,
  signedRecord,
  type PlaybookStore,
  type RecordRow,
} from "./playbook-store.js";
import type { Draft, Outcome } from "./playbook-validation.js";
import type { ManifestSigner } from "./signer.js";

export class PrismaPlaybookStore implements PlaybookStore {
  constructor(private db: RegistryPrismaClient) {}

  static async fromEnv() {
    const db = createRegistryPrismaClient();
    await db.$connect();
    return new PrismaPlaybookStore(db);
  }

  lookup(domain: string, verb?: string) {
    return this.db.playbookRecord.findMany({ where: { domain, verb, status: "active" } });
  }

  get(id: string) {
    return this.db.playbookRecord.findUnique({ where: { id } });
  }

  publish(draft: Draft, signer: ManifestSigner, account: string) {
    return this.db.$transaction(async (tx) => {
      // Separate lock namespaces. Serialize quota checks first, then version
      // allocation even when the first version has no row to lock yet.
      await tx.$queryRawUnsafe("SELECT 1 FROM pg_advisory_xact_lock(1, hashtext($1))", account);
      const count = await tx.playbookRecord.count({
        where: { account_id: account, created_at: { gt: new Date(Date.now() - 3600000) } },
      });
      if (count >= hourlyLimit) return null;
      const { domain, verb } = draft;
      await tx.$queryRawUnsafe(
        "SELECT 1 FROM pg_advisory_xact_lock(2, hashtext($1))",
        domain + ":" + verb,
      );
      const previous = await tx.playbookRecord.findFirst({
        where: { domain, verb },
        orderBy: { version: "desc" },
      });
      await tx.playbookRecord.updateMany({
        where: { domain, verb, status: "active" },
        data: { status: "superseded" },
      });
      return tx.playbookRecord.create({
        data: signedRecord(draft, (previous?.version ?? 0) + 1, signer, account),
      });
    });
  }

  report(id: string, result: Outcome, account_id: string) {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.playbookRecord.findUnique({ where: { id } });
      if (!existing) return null;
      const inserted = await tx.playbookOutcomeRecord.createMany({
        data: [{ ...result, account_id, playbook_id: id }],
        skipDuplicates: true,
      });
      if (!inserted.count) return tx.playbookRecord.findUnique({ where: { id } });
      const [row] = await tx.$queryRawUnsafe<RecordRow[]>(
        `UPDATE "PlaybookRecord" SET
          runs_succeeded = runs_succeeded + CASE WHEN $2 = 'ok' THEN 1 ELSE 0 END,
          runs_failed = runs_failed + CASE WHEN $2 = 'failed' THEN 1 ELSE 0 END,
          consecutive_failures = CASE WHEN $2 = 'ok' THEN 0 ELSE consecutive_failures + 1 END,
          status = CASE WHEN status = 'active' AND $2 = 'failed' AND consecutive_failures + 1 >= $3
            THEN 'demoted' ELSE status END
          WHERE id = $1 RETURNING *`,
        id,
        result.outcome,
        failureLimit,
      );
      if (!row) throw new Error("Missing playbook during outcome update");
      return row;
    });
  }
}
