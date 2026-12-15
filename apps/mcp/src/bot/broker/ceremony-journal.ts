import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import type { DocumentGeneration, OpaqueContextId, OpaquePageId } from "../driver/types.js";
import type { BrokerPrincipal } from "./authority.js";
import { BrokerRefusal } from "./refusal.js";

export type CeremonyKind = "payment" | "login" | "otp" | "submit";

export type CaptureOperationStatus = "in_flight" | "committed" | "ambiguous";

export interface CaptureOperationRecord {
  opScopeKey: string;
  operationId: string;
  nameScopeKey: string;
  status: CaptureOperationStatus;
  entryId: string | null;
  destination: string;
  fieldNames: string[];
  origin: string;
  paramsFingerprint?: string;
  updatedAt: number;
}

export type ReserveCaptureOperationResult =
  | { readonly outcome: "reserved"; readonly record: CaptureOperationRecord }
  | { readonly outcome: "committed"; readonly record: CaptureOperationRecord }
  | { readonly outcome: "in_flight"; readonly record: CaptureOperationRecord }
  | { readonly outcome: "ambiguous"; readonly record: CaptureOperationRecord }
  | { readonly outcome: "parameter_mismatch"; readonly record: CaptureOperationRecord }
  | { readonly outcome: "name_collision"; readonly existingOperationId: string };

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

function bindingsEqual(
  row: ApprovalRow,
  binding: CeremonyBinding,
  options?: { readonly allowOriginScopedFrameWildcard?: boolean },
): boolean {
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
  const allowWildcard = options?.allowOriginScopedFrameWildcard === true;
  if (row.frame_id !== null || (!allowWildcard && binding.frameId !== undefined)) {
    if (row.frame_id !== (binding.frameId ?? null)) return false;
  }
  if (row.frame_doc_gen !== null || (!allowWildcard && binding.frameDocGen !== undefined)) {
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

      CREATE TABLE IF NOT EXISTS capture_operations (
        op_scope_key TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        name_scope_key TEXT NOT NULL,
        status TEXT NOT NULL,
        entry_id TEXT,
        destination TEXT NOT NULL,
        field_names_json TEXT NOT NULL,
        origin TEXT NOT NULL,
        params_fingerprint TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_capture_operations_name_scope
        ON capture_operations(name_scope_key, status);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_capture_operations_unique_name_active
        ON capture_operations(name_scope_key)
        WHERE status IN ('committed', 'in_flight', 'ambiguous');
    `);

    const capCols = this.db.prepare(`PRAGMA table_info(capture_operations)`).all() as Array<{
      name: string;
    }>;
    const capNames = new Set(capCols.map((c) => c.name));
    if (!capNames.has("params_fingerprint")) {
      this.db.exec(
        `ALTER TABLE capture_operations ADD COLUMN params_fingerprint TEXT NOT NULL DEFAULT ''`,
      );
    }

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
      this.db
        .prepare(
          `UPDATE capture_operations
           SET status = 'ambiguous', updated_at = ?
           WHERE status = 'in_flight'`,
        )
        .run(now);
      this.db
        .prepare(
          `UPDATE capture_operations
           SET status = 'ambiguous', updated_at = ?
           WHERE status = 'in_flight'`,
        )
        .run(now);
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
   * Re-bind pending approvals recorded in a session to the new principal after
   * a broker-authorized handoff/resume so approved payments continue across CLI
   * process boundaries without `binding_mismatch`.
   */
  transferPendingApprovals(
    approvalIds: readonly string[],
    fromPrincipal: BrokerPrincipal,
    toPrincipal: BrokerPrincipal,
  ): number {
    if (approvalIds.length === 0) return 0;
    const now = Date.now();
    const tx = this.db.transaction((): number => {
      let transferred = 0;
      const selectStmt = this.db.prepare(
        `SELECT * FROM ceremony_approvals WHERE approval_id = ?`,
      );
      const updateStmt = this.db.prepare(
        `UPDATE ceremony_approvals
         SET principal_client_id = ?, principal_agent_id = ?, updated_at = ?
         WHERE approval_id = ? AND status = 'pending'
           AND principal_client_id = ? AND principal_agent_id = ?`,
      );
      for (const approvalId of approvalIds) {
        const row = selectStmt.get(approvalId) as ApprovalRow | undefined;
        if (
          row === undefined ||
          row.status !== "pending" ||
          row.principal_client_id !== fromPrincipal.clientId ||
          row.principal_agent_id !== fromPrincipal.agentId
        ) {
          continue;
        }
        const info = updateStmt.run(
          toPrincipal.clientId,
          toPrincipal.agentId,
          now,
          approvalId,
          fromPrincipal.clientId,
          fromPrincipal.agentId,
        );
        if (info.changes > 0) {
          transferred += 1;
          this.appendEvent(
            approvalId,
            "approval_transferred",
            {
              fromClientId: fromPrincipal.clientId,
              toClientId: toPrincipal.clientId,
              agentId: toPrincipal.agentId,
            },
            now,
          );
        }
      }
      return transferred;
    });
    return tx.immediate();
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
    const allowOriginScopedFrameWildcard = row.kind === "payment" && input.kind === "payment";
    if (
      row.kind !== input.kind ||
      !bindingsEqual(row, input.binding, { allowOriginScopedFrameWildcard })
    ) {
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

  private rowToCaptureRecord(row: {
    op_scope_key: string;
    operation_id: string;
    name_scope_key: string;
    status: CaptureOperationStatus;
    entry_id: string | null;
    destination: string;
    field_names_json: string;
    origin: string;
    params_fingerprint?: string;
    updated_at: number;
  }): CaptureOperationRecord {
    return {
      opScopeKey: row.op_scope_key,
      operationId: row.operation_id,
      nameScopeKey: row.name_scope_key,
      status: row.status,
      entryId: row.entry_id,
      destination: row.destination,
      fieldNames: JSON.parse(row.field_names_json) as string[],
      origin: row.origin,
      ...(row.params_fingerprint !== undefined && row.params_fingerprint.length > 0
        ? { paramsFingerprint: row.params_fingerprint }
        : {}),
      updatedAt: row.updated_at,
    };
  }

  /**
   * Atomically reserve BOTH `(opScopeKey, nameScopeKey)` under a SQLite IMMEDIATE
   * transaction so concurrent captures racing on the same destination+name cannot
   * both proceed, replays with mismatched capture parameters are rejected, and
   * ambiguous writes keep the name locked until explicitly reconciled.
   */
  reserveCaptureOperation(input: {
    opScopeKey: string;
    operationId: string;
    nameScopeKey: string;
    destination: string;
    fieldNames: string[];
    origin: string;
    paramsFingerprint: string;
  }): ReserveCaptureOperationResult {
    const now = Date.now();
    const tx = this.db.transaction((): ReserveCaptureOperationResult => {
      const existingOp = this.db
        .prepare(`SELECT * FROM capture_operations WHERE op_scope_key = ?`)
        .get(input.opScopeKey) as
        | {
            op_scope_key: string;
            operation_id: string;
            name_scope_key: string;
            status: CaptureOperationStatus;
            entry_id: string | null;
            destination: string;
            field_names_json: string;
            origin: string;
            params_fingerprint: string;
            updated_at: number;
          }
        | undefined;
      if (existingOp !== undefined) {
        const rec = this.rowToCaptureRecord(existingOp);
        const fingerprintMatches =
          existingOp.params_fingerprint.length === 0 ||
          existingOp.params_fingerprint === input.paramsFingerprint;
        if (
          !fingerprintMatches ||
          existingOp.name_scope_key !== input.nameScopeKey ||
          existingOp.destination !== input.destination ||
          existingOp.origin !== input.origin
        ) {
          return { outcome: "parameter_mismatch", record: rec };
        }
        if (existingOp.status === "committed") {
          return { outcome: "committed", record: rec };
        }
        if (existingOp.status === "ambiguous") {
          return { outcome: "ambiguous", record: rec };
        }
        return { outcome: "in_flight", record: rec };
      }

      const existingName = this.db
        .prepare(
          `SELECT operation_id FROM capture_operations
           WHERE name_scope_key = ? AND status IN ('committed', 'in_flight', 'ambiguous')
           LIMIT 1`,
        )
        .get(input.nameScopeKey) as { operation_id: string } | undefined;
      if (existingName !== undefined) {
        return { outcome: "name_collision", existingOperationId: existingName.operation_id };
      }

      this.db
        .prepare(
          `INSERT INTO capture_operations (
             op_scope_key, operation_id, name_scope_key, status,
             entry_id, destination, field_names_json, origin, params_fingerprint, updated_at
           ) VALUES (?, ?, ?, 'in_flight', NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.opScopeKey,
          input.operationId,
          input.nameScopeKey,
          input.destination,
          JSON.stringify(input.fieldNames),
          input.origin,
          input.paramsFingerprint,
          now,
        );
      return {
        outcome: "reserved",
        record: {
          opScopeKey: input.opScopeKey,
          operationId: input.operationId,
          nameScopeKey: input.nameScopeKey,
          status: "in_flight",
          entryId: null,
          destination: input.destination,
          fieldNames: [...input.fieldNames],
          origin: input.origin,
          paramsFingerprint: input.paramsFingerprint,
          updatedAt: now,
        },
      };
    });
    return tx.immediate();
  }

  getCaptureOperation(opScopeKey: string): CaptureOperationRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM capture_operations WHERE op_scope_key = ?`)
      .get(opScopeKey) as
      | {
          op_scope_key: string;
          operation_id: string;
          name_scope_key: string;
          status: CaptureOperationStatus;
          entry_id: string | null;
          destination: string;
          field_names_json: string;
          origin: string;
          params_fingerprint?: string;
          updated_at: number;
        }
      | undefined;
    return row === undefined ? null : this.rowToCaptureRecord(row);
  }

  findCaptureByNameScope(nameScopeKey: string): CaptureOperationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM capture_operations
         WHERE name_scope_key = ? AND status IN ('committed', 'in_flight', 'ambiguous')
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(nameScopeKey) as
      | {
          op_scope_key: string;
          operation_id: string;
          name_scope_key: string;
          status: CaptureOperationStatus;
          entry_id: string | null;
          destination: string;
          field_names_json: string;
          origin: string;
          params_fingerprint?: string;
          updated_at: number;
        }
      | undefined;
    return row === undefined ? null : this.rowToCaptureRecord(row);
  }

  upsertCaptureOperation(record: Omit<CaptureOperationRecord, "updatedAt">): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO capture_operations (
           op_scope_key, operation_id, name_scope_key, status,
           entry_id, destination, field_names_json, origin, params_fingerprint, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(op_scope_key) DO UPDATE SET
           status = excluded.status,
           entry_id = excluded.entry_id,
           destination = excluded.destination,
           field_names_json = excluded.field_names_json,
           origin = excluded.origin,
           params_fingerprint = CASE
             WHEN excluded.params_fingerprint <> '' THEN excluded.params_fingerprint
             ELSE capture_operations.params_fingerprint
           END,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.opScopeKey,
        record.operationId,
        record.nameScopeKey,
        record.status,
        record.entryId,
        record.destination,
        JSON.stringify(record.fieldNames),
        record.origin,
        record.paramsFingerprint ?? "",
        now,
      );
  }

  deleteCaptureOperation(opScopeKey: string): void {
    this.db.prepare(`DELETE FROM capture_operations WHERE op_scope_key = ?`).run(opScopeKey);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
