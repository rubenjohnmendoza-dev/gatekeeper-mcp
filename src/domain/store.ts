import { GENESIS_HEAD } from "./audit";
import type {
  Approval,
  AuditEvent,
  ChainHead,
  Confirmation,
  Exception,
  ExceptionStatus,
  NonEmptyArray,
} from "./types";

/**
 * One atomic write. A state change cannot be expressed without at least one audit event.
 */
export interface StoreChange {
  readonly tenantId: string;
  /** Sealed onto the head that was read before the change was worked out. */
  readonly events: NonEmptyArray<AuditEvent>;
  readonly exception?: Exception;
  readonly approval?: Approval;
  /** Replaces the same approver's earlier confirmation for the same approval, if there is one. */
  readonly confirmation?: Confirmation;
}

export interface AuditChain {
  readonly events: AuditEvent[];
  /** The recorded head, read in the same snapshot as the events. */
  readonly head: ChainHead;
  /**
   * A head recorded outside the database, or null if there is none. It must be read before the
   * events. It may be older than the chain, never newer, unless events have gone missing.
   */
  readonly anchor?: ChainHead | null;
}

export type CommitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "chain_conflict" };

export interface Store {
  listExceptions(tenantId: string, status?: ExceptionStatus): Promise<Exception[]>;
  getException(tenantId: string, id: string): Promise<Exception | null>;
  getApproval(tenantId: string, id: string): Promise<Approval | null>;

  getConfirmation(tenantId: string, tokenHash: string): Promise<Confirmation | null>;

  /** Returns GENESIS_HEAD for a tenant with no events. */
  getAuditHead(tenantId: string): Promise<ChainHead>;
  listAuditEvents(tenantId: string, afterSeq: number, limit: number): Promise<AuditEvent[]>;
  readAuditChain(tenantId: string): Promise<AuditChain>;

  /**
   * Saves everything or nothing.
   *
   * Must return chain_conflict, and save nothing, if another event already follows the
   * same prev_hash. In D1 that is UNIQUE(tenant_id, prev_hash) inside a batch() that also
   * updates the recorded head. The tenant is part of the key because every tenant's first
   * event has the same genesis prev_hash.
   *
   * Every state change appends an event, so this one rule also stops a change that was
   * worked out from stale records. Callers must read the head before the records, and on a
   * conflict start again from the head.
   */
  commit(change: StoreChange): Promise<CommitResult>;
}

interface Tenant {
  readonly exceptions: Map<string, Exception>;
  readonly approvals: Map<string, Approval>;
  /** Keyed by approval and approver, so each approver has at most one per approval. */
  readonly confirmations: Map<string, Confirmation>;
  readonly events: AuditEvent[];
  head: ChainHead;
}

/** For tests. Values are copied in and out, so callers cannot change stored records. */
export class InMemoryStore implements Store {
  readonly #tenants = new Map<string, Tenant>();

  constructor(exceptions: readonly Exception[] = []) {
    for (const exception of exceptions) {
      this.#tenant(exception.tenantId).exceptions.set(exception.id, structuredClone(exception));
    }
  }

  async listExceptions(tenantId: string, status?: ExceptionStatus): Promise<Exception[]> {
    const all = [...this.#tenant(tenantId).exceptions.values()];
    return structuredClone(all.filter((item) => status === undefined || item.status === status));
  }

  async getException(tenantId: string, id: string): Promise<Exception | null> {
    return structuredClone(this.#tenant(tenantId).exceptions.get(id) ?? null);
  }

  async getApproval(tenantId: string, id: string): Promise<Approval | null> {
    return structuredClone(this.#tenant(tenantId).approvals.get(id) ?? null);
  }

  async getConfirmation(tenantId: string, tokenHash: string): Promise<Confirmation | null> {
    const all = [...this.#tenant(tenantId).confirmations.values()];
    return structuredClone(all.find((item) => item.tokenHash === tokenHash) ?? null);
  }

  async getAuditHead(tenantId: string): Promise<ChainHead> {
    return structuredClone(this.#tenant(tenantId).head);
  }

  async listAuditEvents(tenantId: string, afterSeq: number, limit: number): Promise<AuditEvent[]> {
    const later = this.#tenant(tenantId).events.filter((event) => event.seq > afterSeq);
    return structuredClone(later.slice(0, limit));
  }

  async readAuditChain(tenantId: string): Promise<AuditChain> {
    const { events, head } = this.#tenant(tenantId);
    return structuredClone({ events, head });
  }

  async commit(change: StoreChange): Promise<CommitResult> {
    // There is no await below, so nothing else can run between the check and the writes.
    const tenant = this.#tenant(change.tenantId);
    if (change.events[0].prev_hash !== tenant.head.hash) {
      return { ok: false, reason: "chain_conflict" };
    }
    const { events, exception, approval, confirmation } = structuredClone(change);
    for (const event of events) {
      tenant.events.push(event);
      tenant.head = { seq: event.seq, hash: event.hash };
    }
    if (exception) tenant.exceptions.set(exception.id, exception);
    if (approval) tenant.approvals.set(approval.id, approval);
    if (confirmation) {
      const key = JSON.stringify([confirmation.approvalId, confirmation.approverId]);
      tenant.confirmations.set(key, confirmation);
    }
    return { ok: true };
  }

  #tenant(tenantId: string): Tenant {
    let tenant = this.#tenants.get(tenantId);
    if (!tenant) {
      tenant = {
        exceptions: new Map(),
        approvals: new Map(),
        confirmations: new Map(),
        events: [],
        head: GENESIS_HEAD,
      };
      this.#tenants.set(tenantId, tenant);
    }
    return tenant;
  }
}
