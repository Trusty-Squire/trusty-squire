import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import type { DocumentGeneration, OpaqueContextId, OpaquePageId } from "../driver/types.js";
import type { BrokerPrincipal } from "./authority.js";

export type CeremonyKind = "payment" | "login" | "otp" | "submit";

export type CeremonyApprovalStatus =
  | "pending"
  | "consumed"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "aborted"
  | "outcome_unknown";

export interface CeremonyBinding {
  principal: BrokerPrincipal;
  contextId: OpaqueContextId;
  pageId: OpaquePageId;
  docGen: DocumentGeneration;
  topOrigin: string;
  recipientFrameOrigin: string;
}

export interface CeremonyJournalReceipt {
  approvalId: string;
  submitIntentId: string | null;
  kind: CeremonyKind;
  status: CeremonyApprovalStatus;
  dispatchCount: number;
  reconciliationRequired: boolean;
  topOrigin: string;
  recipientFrameOrigin: string;
  reason?: string;
  detail?: Record<string, unknown>;
  updatedAt: number;
}

export interface CeremonyJournalRecord {
  approvalId: string;
  kind: CeremonyKind;
  principal: BrokerPrincipal;
  contextId: OpaqueContextId;
  pageId: OpaquePageId;
  docGen: DocumentGeneration;
  topOrigin: string;
  recipientFrameOrigin: string;
  status: CeremonyApprovalStatus;
  dispatchCount: number;
  submitIntentId: string | null;
  receipt: CeremonyJournalReceipt;
  createdAt: number;
  updatedAt: number;
}

export interface CeremonyJournalEvent {
  seq: number;
  approvalId: string;
  eventType: string;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface RecordApprovalInput {
  approvalId: string;
  kind: CeremonyKind;
  binding: CeremonyBinding;
  detail?: Record<string, unknown>;
}

export interface ConsumeIntentInput {
  approvalId: string;
  submitIntentId: string;
  binding: CeremonyBinding;
  detail?: Record<string, unknown>;
}

export type ConsumeIntentResult =
  | { ok: true; record: CeremonyJournalRecord }
  | {
      ok: false;
      reason: "not_found" | "binding_mismatch" | "duplicate_blocked" | "outcome_unknown";
      message: string;
      record: CeremonyJournalRecord | null;
    };

interface ApprovalRow {
  approval_id: string;
  kind: CeremonyKind;
  principal_client_id: string;
  principal_agent_id: string;
  context_id: string;
  page_id: string;
  doc_gen: number;
  top_origin: string;
  recipient_frame_origin: string;
  status: CeremonyApprovalStatus;
  dispatch_count: number;
  submit_intent_id: string | null;
  receipt_json: string;
  created_at: number;
  updated_at: number;
}

interface EventRow {
  seq: number;
  approval_id: string;
  event_type: string;
  detail_json: string;
  created_at: number;
}

function rowToRecord(row: ApprovalRow): CeremonyJournalRecord {
  let receipt: CeremonyJournalReceipt;
  try {
    receipt = JSON.parse(row.receipt_json) as CeremonyJournalReceipt;
  } catch {
    receipt = {
      approvalId: row.approval_id,
      submitIntentId: row.submit_intent_id,
      kind: row.kind,
      status: row.status,
      dispatchCount: row.dispatch_count,
      reconciliationRequired: row.status === "outcome_unknown",
      topOrigin: row.top_origin,
      recipientFrameOrigin: row.recipient_frame_origin,
      updatedAt: row.updated_at,
    };
  }
  return {
    approvalId: row.approval_id,
    kind: row.kind,
    principal: {
      clientId: row.principal_client_id,
      agentId: row.principal_agent_id,
    },
    contextId: row.context_id as OpaqueContextId,
    pageId: row.page_id as OpaquePageId,
    docGen: row.doc_gen as DocumentGeneration,
    topOrigin: row.top_origin,
    recipientFrameOrigin: row.recipient_frame_origin,
    status: row.status,
    dispatchCount: row.dispatch_count,
    submitIntentId: row.submit_intent_id,
    receipt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bindingsEqual(row: ApprovalRow, binding: CeremonyBinding): boolean {
  return (
    row.principal_client_id === binding.principal.clientId &&
    row.principal_agent_id === binding.principal.agentId &&
    row.context_id === binding.contextId &&
    row.page_id === binding.pageId &&
    row.doc_gen === binding.docGen &&
    row.top_origin === binding.topOrigin &&
    row.recipient_frame_origin === binding.recipientFrameOrigin
  );
}

/**
 * Durable write-ahead SQLite WAL journal for payment/login approval consumption
 * and submission intent.
 *
 * Guarantees:
 * - Approval consumption + submit intent are durably committed in WAL BEFORE
 *   any payment/submit dispatch leaves the broker.
 * - Worker crash/disconnect or broker restart transitions any in-flight
 *   `consumed`/`dispatched` record to `outcome_unknown` with `dispatchCount === 1`,
 *   blocking duplicate submission until explicitly reconciled.
 * - Never stores raw PAN, CVV, password, or OTP values.
 */
export class CeremonyJournal {
  private readonly db: Database.Database;
  private closed = false;

  constructor(readonly dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const Sqlite = loadBetterSqlite3();
    this.db = new Sqlite(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("busy_timeout = 5000");
    this.initSchema();
    this.recoverInFlightOnStartup();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ceremony_approvals (
        approval_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        principal_client_id TEXT NOT NULL,
        principal_agent_id TEXT NOT NULL,
        context_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        doc_gen INTEGER NOT NULL,
        top_origin TEXT NOT NULL,
        recipient_frame_origin TEXT NOT NULL,
        status TEXT NOT NULL,
        dispatch_count INTEGER NOT NULL DEFAULT 0,
        submit_intent_id TEXT UNIQUE,
        receipt_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ceremony_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        approval_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ceremony_events_approval
        ON ceremony_events(approval_id, seq);
    `);
  }

  /**
   * On broker startup against an existing WAL path, any row that was already
   * consumed/dispatched without reaching a terminal outcome becomes
   * `outcome_unknown` so callers can inspect the durable receipt and cannot
   * trigger a duplicate submit.
   */
  private recoverInFlightOnStartup(): void {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const inFlight = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE status IN ('consumed', 'dispatched')`)
        .all() as ApprovalRow[];
      for (const row of inFlight) {
        const receipt: CeremonyJournalReceipt = {
          approvalId: row.approval_id,
          submitIntentId: row.submit_intent_id,
          kind: row.kind,
          status: "outcome_unknown",
          dispatchCount: row.dispatch_count,
          reconciliationRequired: true,
          topOrigin: row.top_origin,
          recipientFrameOrigin: row.recipient_frame_origin,
          reason: "broker_restarted_in_flight",
          updatedAt: now,
        };
        this.db
          .prepare(
            `UPDATE ceremony_approvals
             SET status = 'outcome_unknown', receipt_json = ?, updated_at = ?
             WHERE approval_id = ?`,
          )
          .run(JSON.stringify(receipt), now, row.approval_id);
        this.appendEvent(
          row.approval_id,
          "broker_restarted",
          {
            previousStatus: row.status,
            dispatchCount: row.dispatch_count,
            submitIntentId: row.submit_intent_id,
          },
          now,
        );
      }
    });
    tx();
  }

  private appendEvent(
    approvalId: string,
    eventType: string,
    detail: Record<string, unknown>,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO ceremony_events (approval_id, event_type, detail_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(approvalId, eventType, JSON.stringify(detail), now);
  }

  recordApproval(input: RecordApprovalInput): CeremonyJournalRecord {
    const now = Date.now();
    const tx = this.db.transaction((): CeremonyJournalRecord => {
      const existing = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(input.approvalId) as ApprovalRow | undefined;
      if (existing !== undefined) {
        if (!bindingsEqual(existing, input.binding)) {
          throw new Error(
            `ceremony_approval_binding_conflict: approval ${input.approvalId} already exists with different binding`,
          );
        }
        return rowToRecord(existing);
      }
      const receipt: CeremonyJournalReceipt = {
        approvalId: input.approvalId,
        submitIntentId: null,
        kind: input.kind,
        status: "pending",
        dispatchCount: 0,
        reconciliationRequired: false,
        topOrigin: input.binding.topOrigin,
        recipientFrameOrigin: input.binding.recipientFrameOrigin,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          `INSERT INTO ceremony_approvals (
            approval_id, kind, principal_client_id, principal_agent_id,
            context_id, page_id, doc_gen, top_origin, recipient_frame_origin,
            status, dispatch_count, submit_intent_id, receipt_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?)`,
        )
        .run(
          input.approvalId,
          input.kind,
          input.binding.principal.clientId,
          input.binding.principal.agentId,
          input.binding.contextId,
          input.binding.pageId,
          input.binding.docGen,
          input.binding.topOrigin,
          input.binding.recipientFrameOrigin,
          JSON.stringify(receipt),
          now,
          now,
        );
      this.appendEvent(
        input.approvalId,
        "approval_recorded",
        {
          kind: input.kind,
          topOrigin: input.binding.topOrigin,
          recipientFrameOrigin: input.binding.recipientFrameOrigin,
          docGen: input.binding.docGen,
        },
        now,
      );
      const inserted = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(input.approvalId) as ApprovalRow;
      return rowToRecord(inserted);
    });
    return tx();
  }

  /**
   * Atomically consume a pending approval and record its submission intent in
   * the WAL before dispatching to the browser driver. Any retry against an
   * already-consumed, dispatched, settled, or `outcome_unknown` approval (or
   * duplicate `submitIntentId`) is refused with zero duplicate dispatch.
   */
  consumeApprovalAndRecordIntent(input: ConsumeIntentInput): ConsumeIntentResult {
    const now = Date.now();
    const tx = this.db.transaction((): ConsumeIntentResult => {
      const byIntent = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE submit_intent_id = ?`)
        .get(input.submitIntentId) as ApprovalRow | undefined;
      if (byIntent !== undefined) {
        const record = rowToRecord(byIntent);
        return {
          ok: false,
          reason: record.status === "outcome_unknown" ? "outcome_unknown" : "duplicate_blocked",
          message:
            record.status === "outcome_unknown"
              ? `Submit intent ${input.submitIntentId} has outcome_unknown and requires reconciliation before any retry`
              : `Submit intent ${input.submitIntentId} was already dispatched (${record.status})`,
          record,
        };
      }

      const row = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(input.approvalId) as ApprovalRow | undefined;
      if (row === undefined) {
        return {
          ok: false,
          reason: "not_found",
          message: `Unknown approval ${input.approvalId}`,
          record: null,
        };
      }
      if (!bindingsEqual(row, input.binding)) {
        return {
          ok: false,
          reason: "binding_mismatch",
          message: `Approval ${input.approvalId} does not match current (principal, contextId, pageId, docGen, origin) binding`,
          record: rowToRecord(row),
        };
      }
      if (row.status !== "pending") {
        const record = rowToRecord(row);
        return {
          ok: false,
          reason: record.status === "outcome_unknown" ? "outcome_unknown" : "duplicate_blocked",
          message:
            record.status === "outcome_unknown"
              ? `Approval ${input.approvalId} is outcome_unknown (dispatchCount=${record.dispatchCount}); reconcile before retrying`
              : `Approval ${input.approvalId} already consumed (${record.status}, dispatchCount=${record.dispatchCount})`,
          record,
        };
      }

      const nextDispatchCount = row.dispatch_count + 1;
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: input.submitIntentId,
        kind: row.kind,
        status: "dispatched",
        dispatchCount: nextDispatchCount,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = 'dispatched',
               dispatch_count = ?,
               submit_intent_id = ?,
               receipt_json = ?,
               updated_at = ?
           WHERE approval_id = ? AND status = 'pending'`,
        )
        .run(
          nextDispatchCount,
          input.submitIntentId,
          JSON.stringify(receipt),
          now,
          row.approval_id,
        );
      this.appendEvent(
        row.approval_id,
        "approval_consumed",
        { submitIntentId: input.submitIntentId, dispatchCount: nextDispatchCount },
        now,
      );
      this.appendEvent(
        row.approval_id,
        "submit_intent_logged",
        {
          submitIntentId: input.submitIntentId,
          topOrigin: row.top_origin,
          recipientFrameOrigin: row.recipient_frame_origin,
        },
        now,
      );
      const updated = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(row.approval_id) as ApprovalRow;
      return { ok: true, record: rowToRecord(updated) };
    });
    return tx();
  }

  /**
   * Mark an in-flight approval as `outcome_unknown` when the REPL worker dies
   * or disconnects after submit dispatch before settlement completes.
   */
  markWorkerDisconnected(
    approvalId: string,
    reason = "worker_disconnected_post_submit",
  ): CeremonyJournalRecord | null {
    const now = Date.now();
    const tx = this.db.transaction((): CeremonyJournalRecord | null => {
      const row = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow | undefined;
      if (row === undefined) return null;
      if (row.status !== "consumed" && row.status !== "dispatched") {
        return rowToRecord(row);
      }
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: row.submit_intent_id,
        kind: row.kind,
        status: "outcome_unknown",
        dispatchCount: row.dispatch_count,
        reconciliationRequired: true,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        reason,
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = 'outcome_unknown', receipt_json = ?, updated_at = ?
           WHERE approval_id = ?`,
        )
        .run(JSON.stringify(receipt), now, approvalId);
      this.appendEvent(
        approvalId,
        "worker_disconnected",
        { reason, dispatchCount: row.dispatch_count, submitIntentId: row.submit_intent_id },
        now,
      );
      const updated = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow;
      return rowToRecord(updated);
    });
    return tx();
  }

  /** Mark all in-flight approvals owned by a principal as `outcome_unknown`. */
  markPrincipalInFlightUnknown(
    principalClientId: string,
    reason = "worker_disconnected_post_submit",
  ): CeremonyJournalRecord[] {
    const rows = this.db
      .prepare(
        `SELECT approval_id FROM ceremony_approvals
         WHERE principal_client_id = ? AND status IN ('consumed', 'dispatched')`,
      )
      .all(principalClientId) as Array<{ approval_id: string }>;
    const updated: CeremonyJournalRecord[] = [];
    for (const row of rows) {
      const rec = this.markWorkerDisconnected(row.approval_id, reason);
      if (rec !== null) updated.push(rec);
    }
    return updated;
  }

  markSettled(
    approvalId: string,
    outcome: "succeeded" | "failed" | "aborted",
    detail?: Record<string, unknown>,
    reason?: string,
  ): CeremonyJournalRecord | null {
    const now = Date.now();
    const tx = this.db.transaction((): CeremonyJournalRecord | null => {
      const row = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow | undefined;
      if (row === undefined) return null;
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: row.submit_intent_id,
        kind: row.kind,
        status: outcome,
        dispatchCount: row.dispatch_count,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(reason !== undefined ? { reason } : {}),
        ...(detail !== undefined ? { detail } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = ?, receipt_json = ?, updated_at = ?
           WHERE approval_id = ?`,
        )
        .run(outcome, JSON.stringify(receipt), now, approvalId);
      this.appendEvent(
        approvalId,
        outcome === "aborted" ? "aborted" : "settled",
        { outcome, ...(reason !== undefined ? { reason } : {}), ...(detail ?? {}) },
        now,
      );
      const updated = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow;
      return rowToRecord(updated);
    });
    return tx();
  }

  reconcileOutcome(
    approvalId: string,
    resolvedStatus: "succeeded" | "failed" | "aborted",
    note?: string,
  ): CeremonyJournalRecord {
    const now = Date.now();
    const tx = this.db.transaction((): CeremonyJournalRecord => {
      const row = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow | undefined;
      if (row === undefined) {
        throw new Error(`ceremony_approval_not_found: ${approvalId}`);
      }
      if (row.status !== "outcome_unknown") {
        throw new Error(
          `ceremony_approval_not_unknown: ${approvalId} is ${row.status}, not outcome_unknown`,
        );
      }
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: row.submit_intent_id,
        kind: row.kind,
        status: resolvedStatus,
        dispatchCount: row.dispatch_count,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(note !== undefined ? { reason: note } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = ?, receipt_json = ?, updated_at = ?
           WHERE approval_id = ?`,
        )
        .run(resolvedStatus, JSON.stringify(receipt), now, approvalId);
      this.appendEvent(
        approvalId,
        "reconciled",
        { resolvedStatus, ...(note !== undefined ? { note } : {}) },
        now,
      );
      const updated = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow;
      return rowToRecord(updated);
    });
    return tx();
  }

  getApproval(approvalId: string): CeremonyJournalRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
      .get(approvalId) as ApprovalRow | undefined;
    return row === undefined ? null : rowToRecord(row);
  }

  getBySubmitIntent(submitIntentId: string): CeremonyJournalRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM ceremony_approvals WHERE submit_intent_id = ?`)
      .get(submitIntentId) as ApprovalRow | undefined;
    return row === undefined ? null : rowToRecord(row);
  }

  listUnresolved(): CeremonyJournalRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ceremony_approvals
         WHERE status IN ('consumed', 'dispatched', 'outcome_unknown')
         ORDER BY updated_at DESC`,
      )
      .all() as ApprovalRow[];
    return rows.map(rowToRecord);
  }

  listEvents(approvalId: string): CeremonyJournalEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM ceremony_events WHERE approval_id = ? ORDER BY seq ASC`)
      .all(approvalId) as EventRow[];
    return rows.map((row) => ({
      seq: row.seq,
      approvalId: row.approval_id,
      eventType: row.event_type,
      detail: JSON.parse(row.detail_json) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
