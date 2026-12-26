import { describe, expect, it } from "vitest";
import { GENESIS_HEAD, sealEvents, type AuditDraft } from "../src/domain/audit";
import { InMemoryStore } from "../src/domain/store";
import { exception, NOW, OTHER_TENANT, seededStore, TENANT } from "./fixtures";

function draft(tenantId: string, targetId: string): AuditDraft {
  return {
    tenant_id: tenantId,
    actor: "user-operator",
    actor_role: "operator",
    action: "tool_denied",
    target_type: "tool",
    target_id: targetId,
    payload: {},
    created_at: NOW,
  };
}

describe("InMemoryStore", () => {
  it("refuses a second event on the same prev_hash and saves none of that change", async () => {
    const store = seededStore();
    const winner = await sealEvents(GENESIS_HEAD, [draft(TENANT, "winner")]);
    const loser = await sealEvents(GENESIS_HEAD, [draft(TENANT, "loser")]);

    expect(await store.commit({ tenantId: TENANT, events: winner })).toEqual({ ok: true });
    expect(
      await store.commit({
        tenantId: TENANT,
        events: loser,
        exception: exception({ status: "resolved" }),
      }),
    ).toEqual({ ok: false, reason: "chain_conflict" });

    expect((await store.readAuditChain(TENANT)).events).toEqual([...winner]);
    expect((await store.getException(TENANT, "exc-1"))?.status).toBe("open");
  });

  it("lets every tenant start its own chain from the genesis hash", async () => {
    const store = seededStore();
    for (const tenantId of [TENANT, OTHER_TENANT]) {
      const events = await sealEvents(GENESIS_HEAD, [draft(tenantId, "first")]);
      expect(await store.commit({ tenantId, events })).toEqual({ ok: true });
      expect((await store.getAuditHead(tenantId)).seq).toBe(1);
    }
  });

  it("does not let callers change stored records through returned objects", async () => {
    const store = new InMemoryStore([exception()]);
    const copy = (await store.getException(TENANT, "exc-1")) as { status: string };
    copy.status = "resolved";
    expect((await store.getException(TENANT, "exc-1"))?.status).toBe("open");
  });
});
