import { GENESIS_HEAD } from "../domain/audit";
import type { AuditChain, CommitResult, Store, StoreChange } from "../domain/store";
import type {
  Approval,
  AuditEvent,
  ChainHead,
  Confirmation,
  Exception,
  ExceptionStatus,
} from "../domain/types";

const EXCEPTION_COLUMNS = `id, tenant_id AS tenantId, shipment_ref AS shipmentRef, description,
  status, pending_approval_id AS pendingApprovalId, created_at AS createdAt`;

const APPROVAL_COLUMNS = `id, tenant_id AS tenantId, exception_id AS exceptionId, resolution, status,
  proposed_by AS proposedBy, proposal_reason AS proposalReason, proposed_at AS proposedAt,
  decided_by AS decidedBy, decision_reason AS decisionReason, decided_at AS decidedAt`;

const CONFIRMATION_COLUMNS = `token_hash AS tokenHash, tenant_id AS tenantId, approval_id AS approvalId,
  approver_id AS approverId, decision, issued_at AS issuedAt, expires_at AS expiresAt, used_at AS usedAt`;

const EVENT_COLUMNS = `seq, tenant_id, actor, actor_role, action, target_type, target_id, payload,
  payload_hash, prev_hash, hash, created_at`;

type EventRow = Omit<AuditEvent, "payload"> & { readonly payload: string };

function toEvent(row: EventRow): AuditEvent {
  return { ...row, payload: parsePayload(row.payload) };
}

/** A payload that isn't JSON was tampered with. Returned as text, it fails verification. */
function parsePayload(text: string): AuditEvent["payload"] {
  try {
    return JSON.parse(text) as AuditEvent["payload"];
  } catch {
    return text;
  }
}

/** Another event already follows the same one: refused by the head trigger or the unique key. */
function isChainConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    /audit_chain_conflict|UNIQUE constraint failed: audit_log\./.test(error.message)
  );
}

/** The database rules this relies on are in migrations/0001_schema.sql. */
export class D1Store implements Store {
  readonly #db: D1Database;
  readonly #anchors: KVNamespace;

  constructor(db: D1Database, anchors: KVNamespace) {
    this.#db = db;
    this.#anchors = anchors;
  }

  async listExceptions(tenantId: string, status?: ExceptionStatus): Promise<Exception[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT ${EXCEPTION_COLUMNS} FROM exceptions
         WHERE tenant_id = ?1 AND (?2 IS NULL OR status = ?2) ORDER BY created_at, id`,
      )
      .bind(tenantId, status ?? null)
      .all<Exception>();
    return results;
  }

  getException(tenantId: string, id: string): Promise<Exception | null> {
    return this.#db
      .prepare(`SELECT ${EXCEPTION_COLUMNS} FROM exceptions WHERE tenant_id = ?1 AND id = ?2`)
      .bind(tenantId, id)
      .first<Exception>();
  }

  getApproval(tenantId: string, id: string): Promise<Approval | null> {
    return this.#db
      .prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE tenant_id = ?1 AND id = ?2`)
      .bind(tenantId, id)
      .first<Approval>();
  }

  getConfirmation(tenantId: string, tokenHash: string): Promise<Confirmation | null> {
    return this.#db
      .prepare(
        `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE tenant_id = ?1 AND token_hash = ?2`,
      )
      .bind(tenantId, tokenHash)
      .first<Confirmation>();
  }

  async getAuditHead(tenantId: string): Promise<ChainHead> {
    return (await this.#selectHead(tenantId).first<ChainHead>()) ?? GENESIS_HEAD;
  }

  async listAuditEvents(tenantId: string, afterSeq: number, limit: number): Promise<AuditEvent[]> {
    const { results } = await this.#db
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM audit_log WHERE tenant_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3`,
      )
      .bind(tenantId, afterSeq, limit)
      .all<EventRow>();
    return results.map(toEvent);
  }

  async readAuditChain(tenantId: string): Promise<AuditChain> {
    // Read first. Read last, it could be newer than the events and look like a deletion.
    const anchor = await this.#anchors.get<ChainHead>(anchorKey(tenantId), "json");
    const [events, head] = (await this.#db.batch([
      this.#db
        .prepare(`SELECT ${EVENT_COLUMNS} FROM audit_log WHERE tenant_id = ?1 ORDER BY seq`)
        .bind(tenantId),
      this.#selectHead(tenantId),
    ])) as [D1Result<EventRow>, D1Result<ChainHead>];
    return { events: events.results.map(toEvent), head: head.results[0] ?? GENESIS_HEAD, anchor };
  }

  async commit(change: StoreChange): Promise<CommitResult> {
    try {
      // One transaction. The events go first, so a conflict stops it before anything else.
      await this.#db.batch(this.#statements(change));
    } catch (error) {
      if (isChainConflict(error)) return { ok: false, reason: "chain_conflict" };
      throw error;
    }
    await this.#tryRecordAnchor(change);
    return { ok: true };
  }

  /** Copies the current head to KV and returns it. Only call this after verifying the chain. */
  async recordAnchor(tenantId: string): Promise<ChainHead> {
    const head = await this.getAuditHead(tenantId);
    await this.#putAnchor(tenantId, head);
    return head;
  }

  #putAnchor(tenantId: string, { seq, hash }: ChainHead): Promise<void> {
    return this.#anchors.put(anchorKey(tenantId), JSON.stringify({ seq, hash }));
  }

  #selectHead(tenantId: string): D1PreparedStatement {
    return this.#db.prepare(`SELECT seq, hash FROM audit_head WHERE tenant_id = ?1`).bind(tenantId);
  }

  #statements({ events, exception, approval, confirmation }: StoreChange): D1PreparedStatement[] {
    const statements = events.map((event) =>
      this.#db
        .prepare(
          `INSERT INTO audit_log (${EVENT_COLUMNS})
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
        )
        .bind(
          event.seq,
          event.tenant_id,
          event.actor,
          event.actor_role,
          event.action,
          event.target_type,
          event.target_id,
          JSON.stringify(event.payload),
          event.payload_hash,
          event.prev_hash,
          event.hash,
          event.created_at,
        ),
    );
    if (exception) {
      statements.push(
        this.#db
          .prepare(
            `UPDATE exceptions SET status = ?3, pending_approval_id = ?4 WHERE tenant_id = ?1 AND id = ?2`,
          )
          .bind(exception.tenantId, exception.id, exception.status, exception.pendingApprovalId),
      );
    }
    if (approval) {
      statements.push(
        this.#db
          .prepare(
            `INSERT INTO approvals (tenant_id, id, exception_id, resolution, status, proposed_by,
               proposal_reason, proposed_at, decided_by, decision_reason, decided_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT (tenant_id, id) DO UPDATE SET status = excluded.status,
               decided_by = excluded.decided_by, decision_reason = excluded.decision_reason,
               decided_at = excluded.decided_at`,
          )
          .bind(
            approval.tenantId,
            approval.id,
            approval.exceptionId,
            approval.resolution,
            approval.status,
            approval.proposedBy,
            approval.proposalReason,
            approval.proposedAt,
            approval.decidedBy,
            approval.decisionReason,
            approval.decidedAt,
          ),
      );
    }
    if (confirmation) {
      statements.push(
        this.#db
          .prepare(
            `INSERT INTO confirmations (tenant_id, approval_id, approver_id, token_hash, decision,
               issued_at, expires_at, used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (tenant_id, approval_id, approver_id) DO UPDATE SET
               token_hash = excluded.token_hash, decision = excluded.decision,
               issued_at = excluded.issued_at, expires_at = excluded.expires_at,
               used_at = excluded.used_at`,
          )
          .bind(
            confirmation.tenantId,
            confirmation.approvalId,
            confirmation.approverId,
            confirmation.tokenHash,
            confirmation.decision,
            confirmation.issuedAt,
            confirmation.expiresAt,
            confirmation.usedAt,
          ),
      );
    }
    return statements;
  }

  /**
   * Copies the new head to KV. The change is already saved, so a failure here must not be
   * reported as a failed change. The next write records a newer anchor.
   */
  async #tryRecordAnchor({ tenantId, events }: StoreChange): Promise<void> {
    const last = events[events.length - 1] ?? events[0];
    try {
      await this.#putAnchor(tenantId, { seq: last.seq, hash: last.hash });
    } catch {
      console.warn("audit_anchor_not_recorded");
    }
  }
}

export function anchorKey(tenantId: string): string {
  return `audit-head:${tenantId}`;
}
