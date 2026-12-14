import { randomUUID } from "node:crypto";
import type { ManifestSigner } from "./signer.js";
import type { Draft, Outcome } from "./playbook-validation.js";

export const hourlyLimit = 20;
export const failureLimit = 3;

export function signedRecord(
  draft: Draft,
  version: number,
  signer: ManifestSigner,
  account_id: string,
) {
  const payload = { ...draft, id: randomUUID(), version };
  const envelope = signer.signPayload(payload);
  return {
    ...payload,
    ...envelope,
    signed_at: new Date(envelope.signed_at),
    account_id,
    created_at: new Date(),
    status: "active",
    runs_succeeded: 0,
    runs_failed: 0,
    consecutive_failures: 0,
  };
}

export type RecordRow = ReturnType<typeof signedRecord>;

export interface PlaybookStore {
  lookup(domain: string, verb?: string): Promise<RecordRow[]>;
  get(id: string): Promise<RecordRow | null>;
  // Null means the account has exhausted its hourly quota.
  publish(draft: Draft, signer: ManifestSigner, account: string): Promise<RecordRow | null>;
  report(id: string, result: Outcome, account_id: string): Promise<RecordRow | null>;
}

export class InMemoryPlaybookStore implements PlaybookStore {
  private rows = new Map<string, RecordRow>();
  private outcomes: Array<Outcome & { playbook_id: string; account_id: string }> = [];

  async lookup(domain: string, verb?: string) {
    return [...this.rows.values()].filter(
      (r) => r.domain === domain && r.status === "active" && (!verb || r.verb === verb),
    );
  }

  async get(id: string) {
    return this.rows.get(id) ?? null;
  }

  async publish(draft: Draft, signer: ManifestSigner, account: string) {
    const rows = [...this.rows.values()];
    const since = Date.now() - 3600000;
    if (
      rows.filter((r) => r.account_id === account && r.created_at.getTime() > since).length >=
      hourlyLimit
    )
      return null;
    const previous = rows.filter((r) => r.domain === draft.domain && r.verb === draft.verb).at(-1);
    const row = signedRecord(draft, (previous?.version ?? 0) + 1, signer, account);
    if (previous?.status === "active") previous.status = "superseded";
    this.rows.set(row.id, row);
    return row;
  }

  async report(id: string, result: Outcome, account_id: string) {
    const row = this.rows.get(id);
    if (!row) return null;
    if (this.outcomes.some((r) => r.account_id === account_id && r.run_id === result.run_id))
      return row;
    this.outcomes.push({ ...result, account_id, playbook_id: id });
    if (result.outcome === "ok") {
      row.runs_succeeded++;
      row.consecutive_failures = 0;
    } else {
      row.runs_failed++;
      row.consecutive_failures++;
      if (row.status === "active" && row.consecutive_failures >= failureLimit)
        row.status = "demoted";
    }
    return row;
  }
}
