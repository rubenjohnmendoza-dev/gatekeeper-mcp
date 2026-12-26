import { afterEach, describe, expect, it, vi } from "vitest";
import { GENESIS_HASH, GENESIS_HEAD, sealEvents, type AuditDraft } from "../../../src/domain/audit";
import { createTools, type ToolOptions } from "../../../src/domain/service";
import type { StoreChange } from "../../../src/domain/store";
import type { Identity, Role } from "../../../src/domain/types";
import { anchorKey, D1Store } from "../../../src/store/d1-store";
import { gateFor } from "../../fixtures";
import { bindings, events, openException, store } from "./helpers";

const { DB, AUDIT_ANCHORS } = bindings;
const SCOPES = ["mcp:read", "mcp:write", "mcp:approve"];
const INTACT = { ok: true, data: { valid: true, firstBadSeq: null } };

afterEach(() => {
  vi.restoreAllMocks();
});

/** Each test gets its own tenant, and so its own chain. */
const newTenant = () => `tenant-${crypto.randomUUID()}`;

function as(role: Role, tenantId: string, options: ToolOptions = {}, from = store()) {
  const identity: Identity = { userId: `user-${role}`, tenantId, role, scopes: SCOPES };
  return createTools(identity, from, options);
}

function propose(tenantId: string, exceptionId: string, options?: ToolOptions, from?: D1Store) {
  return as("operator", tenantId, options, from).propose_action({
    exceptionId,
    resolution: "refund",
    reason: "Crushed",
  });
}

const verify = (tenantId: string) => as("viewer", tenantId).verify_audit_chain({ tenantId });

/** Writes `count` events by proposing on new exceptions. */
async function chainOf(count: number): Promise<string> {
  const tenantId = newTenant();
  for (let i = 0; i < count; i += 1) {
    expect((await propose(tenantId, await openException(tenantId))).ok).toBe(true);
  }
  return tenantId;
}

const draft = (tenantId: string, targetId = "t"): AuditDraft => ({
  tenant_id: tenantId,
  actor: "user-x",
  actor_role: "operator",
  action: "tool_denied",
  target_type: "tool",
  target_id: targetId,
  payload: {},
  created_at: "2027-01-04T09:00:00.000Z",
});

/** Removes the protection first, as someone with full access to the database could. */
async function tamper(dropTriggers: string[], ...statements: string[]): Promise<void> {
  const restore = await DB.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name IN (${dropTriggers.map((n) => `'${n}'`).join()})`,
  ).all<{ sql: string }>();
  expect(restore.results).toHaveLength(dropTriggers.length);
  await DB.batch([
    ...dropTriggers.map((name) => DB.prepare(`DROP TRIGGER ${name}`)),
    ...statements.map((sql) => DB.prepare(sql)),
    ...restore.results.map(({ sql }) => DB.prepare(sql)),
  ]);
}

describe("chain in D1", () => {
  it("verify_audit_chain accepts a normal chain stored in D1", async () => {
    const tenantId = await chainOf(3);
    expect((await events(tenantId)).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(await verify(tenantId)).toEqual(INTACT);
    expect(await verify(newTenant())).toEqual(INTACT);
  });

  it("lets every tenant start its own chain from the same genesis hash", async () => {
    const [a, b] = [await chainOf(1), await chainOf(1)];
    expect((await events(a))[0]?.prev_hash).toBe(GENESIS_HASH);
    expect((await events(b))[0]?.prev_hash).toBe(GENESIS_HASH);
  });
});

describe("chain forks", () => {
  it("fork race: simultaneous writers retry and form one unbroken chain", async () => {
    const tenantId = newTenant();
    const ids = await Promise.all(Array.from({ length: 6 }, () => openException(tenantId)));
    const batch = vi.spyOn(DB, "batch");

    const results = await Promise.all(ids.map((id) => propose(tenantId, id)));

    expect(results.every((result) => result.ok)).toBe(true);
    // More writes were tried than succeeded, so there really were conflicts.
    expect(batch.mock.calls.length).toBeGreaterThan(ids.length);
    expect((await events(tenantId)).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await verify(tenantId)).toEqual(INTACT);
  });

  it("chain conflict: retries once on fresh data when another event lands in between", async () => {
    const tenantId = newTenant();
    const exceptionId = await openException(tenantId);
    let interfered = 0;
    class RacedStore extends D1Store {
      override async commit(change: StoreChange) {
        if (interfered === 0) {
          interfered += 1;
          await store().commit({ tenantId, events: await sealEvents(GENESIS_HEAD, [draft(tenantId)]) });
        }
        return super.commit(change);
      }
    }
    expect((await propose(tenantId, exceptionId, {}, new RacedStore(DB, AUDIT_ANCHORS))).ok).toBe(true);
    expect((await events(tenantId)).map((e) => e.action)).toEqual(["tool_denied", "action_proposed"]);
    expect(await verify(tenantId)).toEqual(INTACT);
  });

  it("fails cleanly after the maximum retries, with no partial write and no audit event", async () => {
    const tenantId = newTenant();
    const exceptionId = await openException(tenantId);
    let attempts = 0;
    class AlwaysLateStore extends D1Store {
      override async commit(change: StoreChange) {
        attempts += 1;
        // Someone else always gets there first.
        const head = await store().getAuditHead(tenantId);
        await store().commit({ tenantId, events: await sealEvents(head, [draft(tenantId, "winner")]) });
        return super.commit(change);
      }
    }
    const late = new AlwaysLateStore(DB, AUDIT_ANCHORS);
    const result = await propose(tenantId, exceptionId, { maxCommitAttempts: 3 }, late);

    expect(result).toMatchObject({ ok: false, error: { code: "write_conflict" } });
    expect(attempts).toBe(3);
    expect((await events(tenantId)).map((e) => e.target_id)).toEqual(["winner", "winner", "winner"]);
    expect((await store().getException(tenantId, exceptionId))?.status).toBe("open");
    const saved = await DB.prepare("SELECT COUNT(*) AS n FROM approvals WHERE tenant_id = ?1")
      .bind(tenantId)
      .first<{ n: number }>();
    expect(saved?.n).toBe(0);
    expect(await verify(tenantId)).toEqual(INTACT);
  });

  it("UNIQUE(tenant_id, prev_hash) stops a fork even without the head trigger", async () => {
    const tenantId = await chainOf(1);
    const [fork] = await sealEvents(GENESIS_HEAD, [draft(tenantId)]);
    const insert = `INSERT INTO audit_log SELECT tenant_id, 2, actor, actor_role, action, target_type,
      target_id, payload, payload_hash, '${fork.prev_hash}', '${fork.hash}', created_at
      FROM audit_log WHERE tenant_id = '${tenantId}'`;
    await expect(DB.prepare(insert).run()).rejects.toThrow("audit_chain_conflict");
    await expect(tamper(["audit_log_extends_head"], insert)).rejects.toThrow(
      "UNIQUE constraint failed: audit_log.tenant_id, audit_log.prev_hash",
    );
    expect(await events(tenantId)).toHaveLength(1);
  });

  it("the database refuses an event that skips a position, even with the right prev_hash", async () => {
    const tenantId = await chainOf(1);
    const head = await store().getAuditHead(tenantId);
    const skipping = await sealEvents({ ...head, seq: head.seq + 1 }, [draft(tenantId)]);
    expect(await store().commit({ tenantId, events: skipping })).toEqual({
      ok: false,
      reason: "chain_conflict",
    });
    expect(await events(tenantId)).toHaveLength(1);
  });

  it("rolls the audit event back when the change it describes cannot be saved", async () => {
    const tenantId = newTenant();
    const approval = {
      id: "apr-x",
      tenantId,
      exceptionId: "missing",
      resolution: "refund",
      status: "pending",
      proposedBy: "user-operator",
      proposalReason: "Crushed",
      proposedAt: "2027-01-04T09:00:00.000Z",
      decidedBy: null,
      decisionReason: null,
      decidedAt: null,
    } as const;
    const change = { tenantId, events: await sealEvents(GENESIS_HEAD, [draft(tenantId)]), approval };
    await expect(store().commit(change)).rejects.toThrow("FOREIGN KEY constraint failed");
    expect(await events(tenantId)).toEqual([]);
    expect(await store().getAuditHead(tenantId)).toEqual(GENESIS_HEAD);
  });
});

describe("append-only database rules", () => {
  it("triggers reject UPDATE, DELETE and INSERT OR REPLACE on audit_log", async () => {
    const tenantId = await chainOf(2);
    const before = await events(tenantId);
    const where = `WHERE tenant_id = '${tenantId}'`;
    for (const sql of [
      `UPDATE audit_log SET actor = 'user-y' ${where}`,
      `DELETE FROM audit_log ${where}`,
      `DELETE FROM audit_log ${where} AND seq = 2`,
    ]) {
      await expect(DB.prepare(sql).run(), sql).rejects.toThrow("audit_log is append-only");
    }
    const replace = `INSERT OR REPLACE INTO audit_log SELECT tenant_id, seq, 'user-y', actor_role, action,
      target_type, target_id, payload, payload_hash, prev_hash, hash, created_at FROM audit_log ${where}`;
    await expect(DB.prepare(replace).run()).rejects.toThrow("audit_chain_conflict");
    expect(await events(tenantId)).toEqual(before);
  });

  it("triggers stop the recorded head from being moved back or deleted", async () => {
    const tenantId = await chainOf(2);
    const where = `WHERE tenant_id = '${tenantId}'`;
    for (const sql of [
      `UPDATE audit_head SET seq = 1 ${where}`,
      `UPDATE audit_head SET hash = 'x' ${where}`,
      `DELETE FROM audit_head ${where}`,
    ]) {
      await expect(DB.prepare(sql).run(), sql).rejects.toThrow("audit_head only moves forward");
    }
  });

  it("the database refuses a self-approval and a second pending approval by itself", async () => {
    const tenantId = await chainOf(1);
    const where = `WHERE tenant_id = '${tenantId}'`;
    await expect(
      DB.prepare(`UPDATE approvals SET status = 'approved', decided_by = proposed_by ${where}`).run(),
    ).rejects.toThrow("CHECK constraint failed");
    const copy = `INSERT INTO approvals SELECT tenant_id, 'apr-copy', exception_id, resolution, status,
      proposed_by, proposal_reason, proposed_at, decided_by, decision_reason, decided_at FROM approvals ${where}`;
    await expect(DB.prepare(copy).run()).rejects.toThrow("UNIQUE constraint failed");
  });
});

describe("tampering by someone who can remove the triggers", () => {
  it("verify_audit_chain detects an edited event", async () => {
    const tenantId = await chainOf(3);
    await tamper(
      ["audit_log_no_update"],
      `UPDATE audit_log SET actor = 'user-y' WHERE tenant_id = '${tenantId}' AND seq = 2`,
    );
    expect(await verify(tenantId)).toEqual({ ok: true, data: { valid: false, firstBadSeq: 2 } });
  });

  it("detects deletion of the newest event from the recorded head, even after more writes", async () => {
    const tenantId = await chainOf(3);
    await tamper(
      ["audit_log_no_delete"],
      `DELETE FROM audit_log WHERE tenant_id = '${tenantId}' AND seq = 3`,
    );
    const missing = { ok: true, data: { valid: false, firstBadSeq: 3 } };
    expect(await verify(tenantId)).toEqual(missing);
    expect((await propose(tenantId, await openException(tenantId))).ok).toBe(true);
    expect(await verify(tenantId)).toEqual(missing);
  });

  it("detects deletion of the newest event from the KV anchor when the head row was changed too", async () => {
    const tenantId = await chainOf(3);
    const second = (await events(tenantId))[1];
    await tamper(
      ["audit_log_no_delete", "audit_head_only_forward"],
      `DELETE FROM audit_log WHERE tenant_id = '${tenantId}' AND seq = 3`,
      `UPDATE audit_head SET seq = 2, hash = '${second?.hash}' WHERE tenant_id = '${tenantId}'`,
    );
    expect(await verify(tenantId)).toEqual({ ok: true, data: { valid: false, firstBadSeq: 3 } });

    // Without the anchor this would pass, which is why the anchor is kept outside the database.
    await AUDIT_ANCHORS.delete(anchorKey(tenantId));
    expect(await verify(tenantId)).toEqual(INTACT);
  });

  it("does not report tampering when an anchor is old or could not be written", async () => {
    const tenantId = await chainOf(1);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(AUDIT_ANCHORS, "put").mockRejectedValue(new Error("KV PUT failed: 429"));
    expect((await propose(tenantId, await openException(tenantId))).ok).toBe(true);
    expect(warned).toHaveBeenCalledWith("audit_anchor_not_recorded");
    expect(await AUDIT_ANCHORS.get(anchorKey(tenantId), "json")).toMatchObject({ seq: 1 });
    expect(await verify(tenantId)).toEqual(INTACT);
  });
});

describe("confirmations in D1", () => {
  it("stores only the token's hash, and refuses a token issued to a different approver", async () => {
    const tenantId = newTenant();
    const proposal = await propose(tenantId, await openException(tenantId));
    if (!proposal.ok) throw new Error(proposal.error.code);
    const approvalId = proposal.data.approval.id;
    const other: Identity = { userId: "checker-b", tenantId, role: "approver", scopes: [] };
    const issued = await gateFor(other, store(), { now: () => new Date() }).confirm({
      approvalId,
      decision: "approve",
    });
    if (!issued.ok) throw new Error(issued.error.code);

    const result = await as("approver", tenantId).decide_approval({
      approvalId,
      decision: "approve",
      reason: "Ok",
      confirmationToken: issued.data.token,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "confirmation_wrong_approver" } });
    const rows = await DB.prepare("SELECT * FROM confirmations WHERE tenant_id = ?1").bind(tenantId).all();
    expect(rows.results).toHaveLength(1);
    expect(JSON.stringify([rows.results, await events(tenantId)])).not.toContain(issued.data.token);
  });

  it("keeps the raw reason out of the audit_log table", async () => {
    const tenantId = newTenant();
    const reason = "Ana Example, 12 Sample Street";
    await as("operator", tenantId).propose_action({
      exceptionId: await openException(tenantId),
      resolution: "refund",
      reason,
    });
    const rows = await DB.prepare("SELECT * FROM audit_log WHERE tenant_id = ?1").bind(tenantId).all();
    expect(rows.results).toHaveLength(1);
    expect(JSON.stringify(rows.results)).not.toContain("Ana");
    expect(JSON.stringify(rows.results)).toContain(`\\"length\\":${reason.length}`);
  });
});
