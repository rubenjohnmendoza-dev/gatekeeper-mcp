import { beforeEach, expect, it } from "vitest";
import { applyD1Migrations, reset, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEMO_EXCEPTION_IDS, DEMO_TENANT, resetDemo } from "../../../src/demo/reset";
import { createTools } from "../../../src/domain/service";
import type { Identity, Role } from "../../../src/domain/types";
import { anchorKey } from "../../../src/store/d1-store";
import { gateFor } from "../../fixtures";
import { bindings, events, store } from "./helpers";

const { DB, AUDIT_ANCHORS } = bindings;
const INTACT = { ok: true, data: { valid: true, firstBadSeq: null } };

beforeEach(async () => {
  await reset();
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(DB, TEST_MIGRATIONS);
});

function as(role: Role) {
  const scopes = ["mcp:read", "mcp:write", "mcp:approve"];
  const identity: Identity = { userId: `demo-${role}`, tenantId: DEMO_TENANT, role, scopes };
  return createTools(identity, store());
}

async function propose(exceptionId: string): Promise<string> {
  const result = await as("operator").propose_action({
    exceptionId,
    resolution: "refund",
    reason: "Crushed",
  });
  if (!result.ok) throw new Error(result.error.code);
  return result.data.approval.id;
}

async function confirmed(approvalId: string) {
  const identity: Identity = {
    userId: "demo-approver",
    tenantId: DEMO_TENANT,
    role: "approver",
    scopes: [],
  };
  const gate = gateFor(identity, store(), { now: () => new Date() });
  const result = await gate.confirm({ approvalId, decision: "approve" });
  if (!result.ok) throw new Error(result.error.code);
  const confirmationToken = result.data.token;
  return { approvalId, decision: "approve", reason: "Ok", confirmationToken } as const;
}

const verify = () => as("viewer").verify_audit_chain({ tenantId: DEMO_TENANT });
const statuses = async () => (await store().listExceptions(DEMO_TENANT)).map((e) => [e.id, e.status]);
const allOpen = DEMO_EXCEPTION_IDS.map((id) => [id, "open"]);

it("demo reset reopens the six exceptions, keeps all history and leaves a valid chain", async () => {
  const resolved = await propose("exc-1001");
  expect((await as("approver").decide_approval(await confirmed(resolved))).ok).toBe(true);
  const pending = await propose("exc-1002");
  const unused = await confirmed(pending);
  const before = await events(DEMO_TENANT);

  const result = await resetDemo(store());

  expect(result).toMatchObject({ ok: true, reopened: ["exc-1001", "exc-1002"] });
  expect(await statuses()).toEqual(allOpen);
  const after = await events(DEMO_TENANT);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length)).toMatchObject([
    {
      actor: "demo-reset",
      actor_role: "system",
      action: "demo_reset",
      target_id: "exc-1001",
      payload: { previous_status: "resolved", closed_approval: null },
    },
    { target_id: "exc-1002", payload: { previous_status: "pending_approval", closed_approval: pending } },
  ]);
  expect(await verify()).toEqual(INTACT);
  expect(await AUDIT_ANCHORS.get(anchorKey(DEMO_TENANT), "json")).toEqual({
    seq: after.length,
    hash: after.at(-1)?.hash,
  });

  // A confirmation from before the reset can't be used, and the demo works again.
  expect(await as("approver").decide_approval(unused)).toMatchObject({
    ok: false,
    error: { code: "approval_already_decided" },
  });
  expect((await store().getApproval(DEMO_TENANT, resolved))?.status).toBe("approved");
  expect(await propose("exc-1001")).not.toBe(resolved);
});

it("demo reset adds no events when everything is open, and restores a lost anchor", async () => {
  await propose("exc-1003");
  await resetDemo(store());
  const count = (await events(DEMO_TENANT)).length;
  await AUDIT_ANCHORS.delete(anchorKey(DEMO_TENANT));

  expect(await resetDemo(store())).toMatchObject({ ok: true, reopened: [], head: { seq: count } });
  expect(await events(DEMO_TENANT)).toHaveLength(count);
  expect(await AUDIT_ANCHORS.get(anchorKey(DEMO_TENANT), "json")).toMatchObject({ seq: count });
});

it("demo reset refuses a chain that doesn't verify, and changes nothing", async () => {
  await propose("exc-1004");
  await propose("exc-1005");
  await DB.batch([
    DB.prepare("DROP TRIGGER audit_log_no_update"),
    DB.prepare("UPDATE audit_log SET actor = 'user-y' WHERE seq = 1"),
  ]);
  const before = [await statuses(), await events(DEMO_TENANT)];
  await AUDIT_ANCHORS.delete(anchorKey(DEMO_TENANT));

  expect(await resetDemo(store())).toEqual({ ok: false, reason: "chain_invalid", firstBadSeq: 1 });
  expect([await statuses(), await events(DEMO_TENANT)]).toEqual(before);
  expect(await AUDIT_ANCHORS.get(anchorKey(DEMO_TENANT))).toBeNull();
});

it("demo reset refuses to continue if an invented exception is missing", async () => {
  await DB.prepare("DELETE FROM exceptions WHERE id = 'exc-1006'").run();
  expect(await resetDemo(store())).toEqual({ ok: false, reason: "missing_exception", id: "exc-1006" });
});
