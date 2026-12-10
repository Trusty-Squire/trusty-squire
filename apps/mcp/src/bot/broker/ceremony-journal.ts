import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import type { DocumentGeneration, OpaqueContextId, OpaquePageId } from "../driver/types.js";
import type { BrokerPrincipal } from "./authority.js";
import { BrokerRefusal } from "./refusal.js";

export type CeremonyKind = "payment" | "login" | "otp" | "submit";

export type CeremonyApprovalStatus =
  | "pending"
  | "consumed"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "aborted"
  | "outcome_unknown";

export type ApprovalAuthoritySource = "broker_authority";

export interface CeremonyBinding {
  principal: BrokerPrincipal;
  accountId?: string | null;
  contextId: OpaqueContextId;
  pageId: OpaquePageId;
  docGen: DocumentGeneration;
  topOrigin: string;
  recipientFrameOrigin: string;
  frameId?: string;
  frameDocGen?: DocumentGeneration;
}

export interface CeremonyJournalReceipt {
  approvalId: string;
  submitIntentId: string | null;
  accountId?: string | null;
  kind: CeremonyKind;
  status: CeremonyApprovalStatus;
  dispatchCount: number;
  reconciliationRequired: boolean;
  topOrigin: string;
  recipientFrameOrigin: string;
  frameId?: string;
  frameDocGen?: DocumentGeneration;
  authorizedBy: ApprovalAuthoritySource;
  reason?: string;
  detail?: Record<string, unknown>;
  updatedAt: number;
}

export interface CeremonyJournalRecord {
  approvalId: string;
  kind: CeremonyKind;
  principal: BrokerPrincipal;
  accountId: string | null;
  contextId: OpaqueContextId;
  pageId: OpaquePageId;
  docGen: DocumentGeneration;
  topOrigin: string;
  recipientFrameOrigin: string;
  frameId: string | null;
  frameDocGen: DocumentGeneration | null;
  authorizedBy: ApprovalAuthoritySource;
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
  authorizedBy?: ApprovalAuthoritySource;
  detail?: Record<string, unknown>;
}

export interface VerifyApprovalInput {
  approvalId: string;
  kind: CeremonyKind;
  submitIntentId?: string;
  binding: CeremonyBinding;
}

export type VerifyApprovalResult =
  | { ok: true; record: CeremonyJournalRecord }
  | {
      ok: false;
      reason:
        | "approval_required"
        | "untrusted_approval"
        | "binding_mismatch"
        | "duplicate_submit_blocked"
        | "outcome_unknown";
      message: string;
      record: CeremonyJournalRecord | null;
    };

export interface ConsumeIntentInput {
  approvalId: string;
  kind: CeremonyKind;
  submitIntentId: string;
  binding: CeremonyBinding;
  detail?: Record<string, unknown>;
}

export type ReconcileAuthorization =
  | { readonly kind: "verified_account"; readonly accountId: string }
  | { readonly kind: "verified_operator" };

export interface ReconcileVerifiedPaymentInput {
  readonly approvalId?: string;
  readonly submitIntentId?: string;
  readonly authorization: ReconcileAuthorization;
  readonly topOrigin?: string;
  readonly resolvedStatus: "succeeded" | "failed" | "aborted";
  readonly note?: string;
}

export type ReconcileVerifiedPaymentResult =
  | {
      readonly ok: true;
      readonly record: CeremonyJournalRecord;
      readonly remainingUnresolvedForOrigin: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_arguments"
        | "approval_not_found"
        | "unauthorized_principal"
        | "already_reconciled"
        | "binding_mismatch";
      readonly message: string;
    };

export type ScopedUnresolvedMatch =
  | { kind: "scoped"; record: CeremonyJournalRecord }
  | { kind: "legacy_unscoped"; topOrigin: string; count: number };

export type ConsumeIntentResult =
  | { ok: true; record: CeremonyJournalRecord }
  | {
      ok: false;
      reason:
        | "approval_required"
        | "untrusted_approval"
        | "binding_mismatch"
        | "duplicate_submit_blocked"
        | "outcome_unknown";
      message: string;
      record: CeremonyJournalRecord | null;
      legacyUnscoped?: boolean;
    };

interface ApprovalRow {
  approval_id: string;
  kind: CeremonyKind;
  principal_client_id: string;
  principal_agent_id: string;
  account_id: string | null;
  context_id: string;
  page_id: string;
  doc_gen: number;
  top_origin: string;
  recipient_frame_origin: string;
  frame_id: string | null;
  frame_doc_gen: number | null;
  authorized_by: string;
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
  const authorizedBy = (row.authorized_by || "broker_authority") as ApprovalAuthoritySource;
  let receipt: CeremonyJournalReceipt;
  try {
    receipt = JSON.parse(row.receipt_json) as CeremonyJournalReceipt;
  } catch {
    receipt = {
      approvalId: row.approval_id,
      submitIntentId: row.submit_intent_id,
      ...(row.account_id !== null ? { accountId: row.account_id } : {}),
      kind: row.kind,
      status: row.status,
      dispatchCount: row.dispatch_count,
      reconciliationRequired: row.status === "outcome_unknown",
      topOrigin: row.top_origin,
      recipientFrameOrigin: row.recipient_frame_origin,
      ...(row.frame_id !== null ? { frameId: row.frame_id } : {}),
      ...(row.frame_doc_gen !== null
        ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
        : {}),
      authorizedBy,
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
    accountId: row.account_id ?? null,
    contextId: row.context_id as OpaqueContextId,
    pageId: row.page_id as OpaquePageId,
    docGen: row.doc_gen as DocumentGeneration,
    topOrigin: row.top_origin,
    recipientFrameOrigin: row.recipient_frame_origin,
    frameId: row.frame_id ?? null,
    frameDocGen: row.frame_doc_gen === null ? null : (row.frame_doc_gen as DocumentGeneration),
    authorizedBy,
    status: row.status,
    dispatchCount: row.dispatch_count,
    submitIntentId: row.submit_intent_id,
    receipt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bindingsEqual(row: ApprovalRow, binding: CeremonyBinding): boolean {
  if (
    row.principal_client_id !== binding.principal.clientId ||
    row.principal_agent_id !== binding.principal.agentId ||
    (row.account_id ?? null) !== (binding.accountId ?? null) ||
    row.context_id !== binding.contextId ||
    row.page_id !== binding.pageId ||
    row.doc_gen !== binding.docGen ||
    row.top_origin !== binding.topOrigin ||
    row.recipient_frame_origin !== binding.recipientFrameOrigin
  ) {
    return false;
  }
  if (row.frame_id !== null || binding.frameId !== undefined) {
    if (row.frame_id !== (binding.frameId ?? null)) return false;
  }
  if (row.frame_doc_gen !== null || binding.frameDocGen !== undefined) {
    return row.frame_doc_gen === (binding.frameDocGen ?? null);
  }
  return true;
}

/**
 * Durable write-ahead SQLite WAL journal for payment/login approval consumption
 * and submission intent.
 *
 * Guarantees:
 * - Only trusted broker-authorized approvals bound to `(principal, kind,
 *   contextId, pageId, docGen, topOrigin, recipientFrameOrigin, frameDocGen)`
 *   can be consumed.
 * - Approval consumption + submit intent are durably committed in WAL BEFORE
 *   any payment/submit dispatch leaves the broker.
 * - Worker crash/disconnect or broker restart transitions any in-flight
 *   `consumed`/`dispatched` record to `outcome_unknown` with `dispatchCount === 1`,
 *   blocking duplicate submission and ignoring late completions until explicitly
 *   reconciled.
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
        account_id TEXT,
        context_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        doc_gen INTEGER NOT NULL,
        top_origin TEXT NOT NULL,
        recipient_frame_origin TEXT NOT NULL,
        frame_id TEXT,
        frame_doc_gen INTEGER,
        authorized_by TEXT NOT NULL DEFAULT 'broker_authority',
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

    const cols = this.db.prepare(`PRAGMA table_info(ceremony_approvals)`).all() as Array<{
      name: string;
    }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has("frame_id")) {
      this.db.exec(`ALTER TABLE ceremony_approvals ADD COLUMN frame_id TEXT`);
    }
    if (!names.has("frame_doc_gen")) {
      this.db.exec(`ALTER TABLE ceremony_approvals ADD COLUMN frame_doc_gen INTEGER`);
    }
    if (!names.has("authorized_by")) {
      this.db.exec(
        `ALTER TABLE ceremony_approvals ADD COLUMN authorized_by TEXT NOT NULL DEFAULT 'broker_authority'`,
      );
    }
    if (!names.has("account_id")) {
      this.db.exec(`ALTER TABLE ceremony_approvals ADD COLUMN account_id TEXT`);
    }
  }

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
          ...(row.account_id !== null ? { accountId: row.account_id } : {}),
          kind: row.kind,
          status: "outcome_unknown",
          dispatchCount: row.dispatch_count,
          reconciliationRequired: true,
          topOrigin: row.top_origin,
          recipientFrameOrigin: row.recipient_frame_origin,
          ...(row.frame_doc_gen !== null
            ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
            : {}),
          authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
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
    const authorizedBy: ApprovalAuthoritySource = input.authorizedBy ?? "broker_authority";
    const tx = this.db.transaction((): CeremonyJournalRecord => {
      const existing = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(input.approvalId) as ApprovalRow | undefined;
      if (existing !== undefined) {
        if (existing.kind !== input.kind || !bindingsEqual(existing, input.binding)) {
          throw new BrokerRefusal(
            "binding_mismatch",
            `Approval ${input.approvalId} already exists with different binding`,
          );
        }
        return rowToRecord(existing);
      }
      const receipt: CeremonyJournalReceipt = {
        approvalId: input.approvalId,
        submitIntentId: null,
        ...(input.binding.accountId != null ? { accountId: input.binding.accountId } : {}),
        kind: input.kind,
        status: "pending",
        dispatchCount: 0,
        reconciliationRequired: false,
        topOrigin: input.binding.topOrigin,
        recipientFrameOrigin: input.binding.recipientFrameOrigin,
        ...(input.binding.frameId !== undefined ? { frameId: input.binding.frameId } : {}),
        ...(input.binding.frameDocGen !== undefined
          ? { frameDocGen: input.binding.frameDocGen }
          : {}),
        authorizedBy,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          `INSERT INTO ceremony_approvals (
            approval_id, kind, principal_client_id, principal_agent_id, account_id,
            context_id, page_id, doc_gen, top_origin, recipient_frame_origin,
            frame_id, frame_doc_gen, authorized_by,
            status, dispatch_count, submit_intent_id, receipt_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?)`,
        )
        .run(
          input.approvalId,
          input.kind,
          input.binding.principal.clientId,
          input.binding.principal.agentId,
          input.binding.accountId ?? null,
          input.binding.contextId,
          input.binding.pageId,
          input.binding.docGen,
          input.binding.topOrigin,
          input.binding.recipientFrameOrigin,
          input.binding.frameId ?? null,
          input.binding.frameDocGen ?? null,
          authorizedBy,
          JSON.stringify(receipt),
          now,
          now,
        );
      this.appendEvent(
        input.approvalId,
        "approval_recorded",
        {
          kind: input.kind,
          authorizedBy,
          topOrigin: input.binding.topOrigin,
          recipientFrameOrigin: input.binding.recipientFrameOrigin,
          docGen: input.binding.docGen,
          ...(input.binding.frameDocGen !== undefined
            ? { frameDocGen: input.binding.frameDocGen }
            : {}),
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
   * Read-only pre-fill verification: proves that a trusted pending approval
   * exists for this exact `(principal, kind, contextId, pageId, docGen,
   * topOrigin, recipientFrameOrigin, frameDocGen)` and that neither the
   * approval nor `submitIntentId` is already consumed or `outcome_unknown`.
   */
  verifyPendingApproval(input: VerifyApprovalInput): VerifyApprovalResult {
    if (input.submitIntentId !== undefined) {
      const byIntent = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE submit_intent_id = ?`)
        .get(input.submitIntentId) as ApprovalRow | undefined;
      if (byIntent !== undefined) {
        const record = rowToRecord(byIntent);
        return {
          ok: false,
          reason:
            record.status === "outcome_unknown" ? "outcome_unknown" : "duplicate_submit_blocked",
          message:
            record.status === "outcome_unknown"
              ? `Submit intent ${input.submitIntentId} has outcome_unknown (dispatchCount=${record.dispatchCount}); reconcile before retrying`
              : `Submit intent ${input.submitIntentId} was already dispatched (${record.status}, dispatchCount=${record.dispatchCount})`,
          record,
        };
      }
    }

    const row = this.db
      .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
      .get(input.approvalId) as ApprovalRow | undefined;
    if (row === undefined) {
      return {
        ok: false,
        reason: "approval_required",
        message: `Trusted approval ${input.approvalId} is required before filling`,
        record: null,
      };
    }

    const record = rowToRecord(row);
    if (row.authorized_by !== "broker_authority") {
      return {
        ok: false,
        reason: "untrusted_approval",
        message: `Approval ${input.approvalId} was not issued by a trusted broker authority`,
        record,
      };
    }
    if (row.status !== "pending") {
      return {
        ok: false,
        reason:
          record.status === "outcome_unknown" ? "outcome_unknown" : "duplicate_submit_blocked",
        message:
          record.status === "outcome_unknown"
            ? `Approval ${input.approvalId} is outcome_unknown (dispatchCount=${record.dispatchCount}); reconcile before retrying`
            : `Approval ${input.approvalId} already finalized/consumed (${record.status}, dispatchCount=${record.dispatchCount})`,
        record,
      };
    }
    if (row.kind !== input.kind || !bindingsEqual(row, input.binding)) {
      return {
        ok: false,
        reason: "binding_mismatch",
        message: `Approval ${input.approvalId} does not match current (principal, kind, page, docGen, frame, origin) binding`,
        record,
      };
    }
    return { ok: true, record };
  }

  /**
   * Atomically consume a pending trusted approval and record its submission
   * intent in WAL before dispatching to the browser driver.
   */
  consumeApprovalAndRecordIntent(input: ConsumeIntentInput): ConsumeIntentResult {
    const now = Date.now();
    const tx = this.db.transaction((): ConsumeIntentResult => {
      const verified = this.verifyPendingApproval({
        approvalId: input.approvalId,
        kind: input.kind,
        submitIntentId: input.submitIntentId,
        binding: input.binding,
      });
      if (!verified.ok) return verified;

      // Atomically recheck checkout-wide unresolved ceremonies INSIDE the
      // IMMEDIATE transaction so two concurrent approvals for the same checkout
      // cannot both slip past pre-ceremony checks, and pre-migration NULL-account
      // rows still block without exposing cross-account details.
      const blocking = this.findBlockingUnresolvedForScope({
        kind: input.kind,
        accountId: input.binding.accountId ?? null,
        topOrigin: input.binding.topOrigin,
        excludeApprovalId: input.approvalId,
      });
      if (blocking !== null) {
        if (blocking.kind === "legacy_unscoped") {
          return {
            ok: false,
            reason: "outcome_unknown",
            legacyUnscoped: true,
            message:
              "An unresolved pre-migration ceremony exists for this checkout; reconcile before retrying",
            record: null,
          };
        }
        return {
          ok: false,
          reason: "outcome_unknown",
          message: `Payment ${blocking.record.approvalId} is ${blocking.record.status} (dispatchCount=${blocking.record.dispatchCount}); reconcile before retrying`,
          record: blocking.record,
        };
      }

      const row = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(input.approvalId) as ApprovalRow;
      const nextDispatchCount = row.dispatch_count + 1;
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: input.submitIntentId,
        ...(row.account_id !== null ? { accountId: row.account_id } : {}),
        kind: row.kind,
        status: "dispatched",
        dispatchCount: nextDispatchCount,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(row.frame_doc_gen !== null
          ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
          : {}),
        authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        updatedAt: now,
      };
      const changed = this.db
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
      if (changed.changes !== 1) {
        const current = this.db
          .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
          .get(row.approval_id) as ApprovalRow;
        const currentRec = rowToRecord(current);
        return {
          ok: false,
          reason:
            currentRec.status === "outcome_unknown"
              ? "outcome_unknown"
              : "duplicate_submit_blocked",
          message: `Approval ${input.approvalId} transitioned concurrently (${currentRec.status})`,
          record: currentRec,
        };
      }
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
    return tx.immediate();
  }

  /**
   * Revoke a pending approval only when owned by the calling principal.
   */
  revokeApproval(
    approvalId: string,
    principal: BrokerPrincipal,
    reason = "revoked_by_owner",
  ): CeremonyJournalRecord {
    const now = Date.now();
    const tx = this.db.transaction((): CeremonyJournalRecord => {
      const row = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow | undefined;
      if (row === undefined) {
        throw new BrokerRefusal("not_found", `Unknown approval ${approvalId}`);
      }
      if (
        row.principal_client_id !== principal.clientId ||
        row.principal_agent_id !== principal.agentId
      ) {
        throw new BrokerRefusal(
          "unauthorized_principal",
          `Principal ${principal.clientId} does not own approval ${approvalId}`,
        );
      }
      if (row.status !== "pending") {
        throw new BrokerRefusal(
          "cannot_revoke",
          `Approval ${approvalId} is ${row.status} and cannot be revoked`,
        );
      }
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: row.submit_intent_id,
        kind: row.kind,
        status: "aborted",
        dispatchCount: row.dispatch_count,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(row.frame_doc_gen !== null
          ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
          : {}),
        authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
        reason,
        detail: { revoked: true },
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = 'aborted', receipt_json = ?, updated_at = ?
           WHERE approval_id = ? AND status = 'pending'`,
        )
        .run(JSON.stringify(receipt), now, approvalId);
      this.appendEvent(approvalId, "revoked", { reason, clientId: principal.clientId }, now);
      const updated = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(approvalId) as ApprovalRow;
      return rowToRecord(updated);
    });
    return tx();
  }

  /**
   * Mark an in-flight approval as `outcome_unknown` when the REPL worker or
   * client disconnects/closes after submit dispatch before settlement completes.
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
        ...(row.frame_doc_gen !== null
          ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
          : {}),
        authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
        reason,
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = 'outcome_unknown', receipt_json = ?, updated_at = ?
           WHERE approval_id = ? AND status IN ('consumed', 'dispatched')`,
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

  /**
   * Settle an in-flight approval. NEVER overwrites `outcome_unknown`: once an
   * approval becomes `outcome_unknown`, late driver completions are ignored and
   * logged until explicit `reconcileOutcome()` is invoked.
   */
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
      if (row.status === "outcome_unknown") {
        this.appendEvent(
          approvalId,
          "late_settlement_ignored_while_unknown",
          { attemptedOutcome: outcome, ...(reason !== undefined ? { reason } : {}) },
          now,
        );
        return rowToRecord(row);
      }
      if (
        row.status !== "consumed" &&
        row.status !== "dispatched" &&
        !(row.status === "pending" && outcome === "aborted")
      ) {
        return rowToRecord(row);
      }
      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: row.submit_intent_id,
        kind: row.kind,
        status: outcome,
        dispatchCount: row.dispatch_count,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(row.frame_doc_gen !== null
          ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
          : {}),
        authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
        ...(reason !== undefined ? { reason } : {}),
        ...(detail !== undefined ? { detail } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = ?, receipt_json = ?, updated_at = ?
           WHERE approval_id = ? AND status IN ('pending', 'consumed', 'dispatched')`,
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
        ...(row.frame_doc_gen !== null
          ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
          : {}),
        authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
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

  /**
   * Query unresolved ceremonies strictly scoped to the authorized account and
   * checkout origin so one account/merchant never blocks or leaks into another.
   */
  listUnresolvedForScope(scope: {
    kind?: CeremonyKind;
    accountId?: string | null;
    topOrigin?: string;
  }): CeremonyJournalRecord[] {
    const clauses = ["status IN ('consumed', 'dispatched', 'outcome_unknown')"];
    const params: unknown[] = [];
    if (scope.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(scope.kind);
    }
    if (scope.topOrigin !== undefined) {
      clauses.push("top_origin = ?");
      params.push(scope.topOrigin);
    }
    if (scope.accountId != null && scope.accountId.length > 0) {
      clauses.push("account_id = ?");
      params.push(scope.accountId);
    } else {
      clauses.push("account_id IS NULL");
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ceremony_approvals
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC`,
      )
      .all(...params) as ApprovalRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Check whether an unresolved ceremony blocks a new attempt on `(kind, accountId, topOrigin)`.
   * Exact-account matches return full record metadata for the caller; pre-migration
   * rows with `account_id IS NULL` return a redacted `{ kind: "legacy_unscoped" }`
   * sentinel when queried by a named account so reconciliation is preserved without
   * exposing legacy approval IDs or submit intents across accounts.
   */
  findBlockingUnresolvedForScope(scope: {
    kind?: CeremonyKind;
    accountId?: string | null;
    topOrigin: string;
    excludeApprovalId?: string;
  }): ScopedUnresolvedMatch | null {
    const exact = this.listUnresolvedForScope({
      ...(scope.kind !== undefined ? { kind: scope.kind } : {}),
      accountId: scope.accountId ?? null,
      topOrigin: scope.topOrigin,
    }).find((rec) => scope.excludeApprovalId === undefined || rec.approvalId !== scope.excludeApprovalId);
    if (exact !== undefined) {
      return { kind: "scoped", record: exact };
    }
    if (scope.accountId != null && scope.accountId.length > 0) {
      const legacy = this.listUnresolvedForScope({
        ...(scope.kind !== undefined ? { kind: scope.kind } : {}),
        accountId: null,
        topOrigin: scope.topOrigin,
      }).filter((rec) => scope.excludeApprovalId === undefined || rec.approvalId !== scope.excludeApprovalId);
      if (legacy.length > 0) {
        return { kind: "legacy_unscoped", topOrigin: scope.topOrigin, count: legacy.length };
      }
    }
    return null;
  }

  /**
   * Look up a single ceremony record by approvalId and/or submitIntentId for
   * pre-reconciliation inspection (validates both identifiers refer to the same
   * row when both are supplied).
   */
  lookupForReconciliation(selector: {
    approvalId?: string;
    submitIntentId?: string;
  }): CeremonyJournalRecord | null {
    const hasApprovalId = typeof selector.approvalId === "string" && selector.approvalId.length > 0;
    const hasIntentId =
      typeof selector.submitIntentId === "string" && selector.submitIntentId.length > 0;
    if (!hasApprovalId && !hasIntentId) return null;
    const rowByApproval = hasApprovalId
      ? (this.db
          .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
          .get(selector.approvalId!) as ApprovalRow | undefined)
      : undefined;
    const rowByIntent = hasIntentId
      ? (this.db
          .prepare(`SELECT * FROM ceremony_approvals WHERE submit_intent_id = ?`)
          .get(selector.submitIntentId!) as ApprovalRow | undefined)
      : undefined;
    if (hasApprovalId && hasIntentId) {
      if (
        rowByApproval === undefined ||
        rowByIntent === undefined ||
        rowByApproval.approval_id !== rowByIntent.approval_id
      ) {
        return null;
      }
    }
    const row = rowByApproval ?? rowByIntent;
    return row === undefined ? null : rowToRecord(row);
  }

  /**
   * Reconcile a single individually verified unresolved PAYMENT ceremony once
   * the broker has independently authenticated account ownership or explicit
   * operator authorization for a pre-migration (`account_id IS NULL`) record.
   */
  reconcileVerifiedPayment(input: ReconcileVerifiedPaymentInput): ReconcileVerifiedPaymentResult {
    const hasApprovalId = typeof input.approvalId === "string" && input.approvalId.length > 0;
    const hasIntentId = typeof input.submitIntentId === "string" && input.submitIntentId.length > 0;
    if (!hasApprovalId && !hasIntentId) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: "Reconciliation requires an individual approvalId or submitIntentId",
      };
    }
    const now = Date.now();
    const tx = this.db.transaction((): ReconcileVerifiedPaymentResult => {
      const rowByApproval = hasApprovalId
        ? (this.db
            .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
            .get(input.approvalId!) as ApprovalRow | undefined)
        : undefined;
      const rowByIntent = hasIntentId
        ? (this.db
            .prepare(`SELECT * FROM ceremony_approvals WHERE submit_intent_id = ?`)
            .get(input.submitIntentId!) as ApprovalRow | undefined)
        : undefined;
      if (hasApprovalId && hasIntentId) {
        if (
          rowByApproval === undefined ||
          rowByIntent === undefined ||
          rowByApproval.approval_id !== rowByIntent.approval_id
        ) {
          return {
            ok: false,
            code: "approval_not_found",
            message: "No matching payment record found for the supplied identifiers",
          };
        }
      }
      const row = rowByApproval ?? rowByIntent;
      if (row === undefined) {
        return {
          ok: false,
          code: "approval_not_found",
          message: "No matching payment record found",
        };
      }

      if (row.kind !== "payment") {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `Only payment ceremonies can be reconciled (got ${row.kind})`,
        };
      }

      const verifiedAccountId =
        input.authorization.kind === "verified_account" ? input.authorization.accountId : null;

      if (row.account_id !== null) {
        if (
          input.authorization.kind !== "verified_account" ||
          row.account_id !== input.authorization.accountId
        ) {
          return {
            ok: false,
            code: "unauthorized_principal",
            message: "Caller is not authorized to reconcile this payment",
          };
        }
        if (input.topOrigin !== undefined && input.topOrigin !== row.top_origin) {
          return {
            ok: false,
            code: "binding_mismatch",
            message: "Checkout origin does not match the specified payment record",
          };
        }
      } else {
        // Pre-migration NULL-account row: requires exact checkout origin plus
        // broker-verified account ownership or explicit operator authorization.
        if (input.topOrigin === undefined || input.topOrigin.length === 0) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: "Reconciling a pre-migration payment requires topOrigin matching the checkout",
          };
        }
        if (input.topOrigin !== row.top_origin) {
          return {
            ok: false,
            code: "binding_mismatch",
            message: "Checkout origin does not match the specified pre-migration payment record",
          };
        }
      }

      if (
        row.status !== "consumed" &&
        row.status !== "dispatched" &&
        row.status !== "outcome_unknown"
      ) {
        return {
          ok: false,
          code: "already_reconciled",
          message: `Payment ${row.approval_id} is already in terminal status ${row.status}`,
        };
      }

      const receipt: CeremonyJournalReceipt = {
        approvalId: row.approval_id,
        submitIntentId: row.submit_intent_id,
        ...(row.account_id !== null ? { accountId: row.account_id } : {}),
        kind: row.kind,
        status: input.resolvedStatus,
        dispatchCount: row.dispatch_count,
        reconciliationRequired: false,
        topOrigin: row.top_origin,
        recipientFrameOrigin: row.recipient_frame_origin,
        ...(row.frame_id !== null ? { frameId: row.frame_id } : {}),
        ...(row.frame_doc_gen !== null
          ? { frameDocGen: row.frame_doc_gen as DocumentGeneration }
          : {}),
        authorizedBy: (row.authorized_by || "broker_authority") as ApprovalAuthoritySource,
        reason: input.note ?? "reconciled_verified_payment",
        updatedAt: now,
      };
      this.db
        .prepare(
          `UPDATE ceremony_approvals
           SET status = ?, receipt_json = ?, updated_at = ?
           WHERE approval_id = ?`,
        )
        .run(input.resolvedStatus, JSON.stringify(receipt), now, row.approval_id);
      this.appendEvent(
        row.approval_id,
        "reconciled",
        {
          resolvedStatus: input.resolvedStatus,
          legacyUnscoped: row.account_id === null,
          authorizationKind: input.authorization.kind,
          ...(verifiedAccountId !== null ? { reconciledByAccountId: verifiedAccountId } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
        now,
      );
      const updated = this.db
        .prepare(`SELECT * FROM ceremony_approvals WHERE approval_id = ?`)
        .get(row.approval_id) as ApprovalRow;
      const scopedRemaining =
        verifiedAccountId !== null
          ? this.listUnresolvedForScope({
              kind: row.kind,
              accountId: verifiedAccountId,
              topOrigin: row.top_origin,
            }).length
          : 0;
      const legacyRemaining = this.listUnresolvedForScope({
        kind: row.kind,
        accountId: null,
        topOrigin: row.top_origin,
      }).length;
      return {
        ok: true,
        record: rowToRecord(updated),
        remainingUnresolvedForOrigin: scopedRemaining + legacyRemaining,
      };
    });
    return tx.immediate();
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
