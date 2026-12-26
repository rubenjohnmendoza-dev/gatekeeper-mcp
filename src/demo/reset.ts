import { sealEvents, verifyChain, type AuditDraft } from "../domain/audit";
import type { StoreChange } from "../domain/store";
import type { Approval, ChainHead, Exception } from "../domain/types";
import type { D1Store } from "../store/d1-store";

export const DEMO_TENANT = "northwind-freight";

/** The invented exceptions from migrations/0002_demo_exceptions.sql. */
export const DEMO_EXCEPTION_IDS = [
  "exc-1001",
  "exc-1002",
  "exc-1003",
  "exc-1004",
  "exc-1005",
  "exc-1006",
] as const;

const ACTOR = "demo-reset";
const MAX_ATTEMPTS = 10;

export type ResetResult =
  | { readonly ok: true; readonly reopened: string[]; readonly head: ChainHead }
  | { readonly ok: false; readonly reason: "chain_invalid"; readonly firstBadSeq: number | null }
  | { readonly ok: false; readonly reason: "missing_exception" | "write_conflict"; readonly id: string };

/**
 * Reopens the demo exceptions without touching history. Nothing is deleted: each reopened
 * exception adds a demo_reset event to the audit chain, and an open proposal is closed.
 *
 * It refuses to run on a chain that doesn't verify. Recording a new anchor for a broken chain
 * would hide the evidence.
 */
export async function resetDemo(
  store: D1Store,
  now: () => Date = () => new Date(),
): Promise<ResetResult> {
  const { events, head, anchor } = await store.readAuditChain(DEMO_TENANT);
  const { valid, firstBadSeq } = await verifyChain(DEMO_TENANT, events, head, anchor);
  if (!valid) return { ok: false, reason: "chain_invalid", firstBadSeq };

  for (const id of DEMO_EXCEPTION_IDS) {
    if (!(await store.getException(DEMO_TENANT, id))) return { ok: false, reason: "missing_exception", id };
  }
  const reopened: string[] = [];
  for (const id of DEMO_EXCEPTION_IDS) {
    const outcome = await reopen(store, id, now);
    if (outcome === "conflict") return { ok: false, reason: "write_conflict", id };
    if (outcome === "reopened") reopened.push(id);
  }
  return { ok: true, reopened, head: await store.recordAnchor(DEMO_TENANT) };
}

async function reopen(
  store: D1Store,
  id: string,
  now: () => Date,
): Promise<"reopened" | "already_open" | "conflict"> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    // Read the head before any record. See Store.commit.
    const head = await store.getAuditHead(DEMO_TENANT);
    const exception = (await store.getException(DEMO_TENANT, id)) as Exception;
    if (exception.status === "open") return "already_open";
    const pending = exception.pendingApprovalId
      ? await store.getApproval(DEMO_TENANT, exception.pendingApprovalId)
      : null;

    const timestamp = now().toISOString();
    const draft: AuditDraft = {
      tenant_id: DEMO_TENANT,
      actor: ACTOR,
      actor_role: "system",
      action: "demo_reset",
      target_type: "exception",
      target_id: id,
      payload: { previous_status: exception.status, closed_approval: pending?.id ?? null },
      created_at: timestamp,
    };
    const change: StoreChange = {
      tenantId: DEMO_TENANT,
      events: await sealEvents(head, [draft]),
      exception: { ...exception, status: "open", pendingApprovalId: null },
      ...(pending ? { approval: close(pending, timestamp) } : {}),
    };
    if ((await store.commit(change)).ok) return "reopened";
  }
  return "conflict";
}

function close(approval: Approval, timestamp: string): Approval {
  return {
    ...approval,
    status: "rejected",
    decidedBy: ACTOR,
    decisionReason: "Demo reset",
    decidedAt: timestamp,
  };
}
