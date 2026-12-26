import { describe, expect, it } from "vitest";
import { runAgent } from "../../../agent/loop";
import { bypassMock, ScriptedProvider, type Move } from "../../../agent/providers/scripted";
import type { Identity } from "../../../src/domain/types";
import { connect } from "../browser";
import {
  bindings,
  callTool,
  codeOf,
  confirmAsPerson,
  events,
  openException,
  send,
  store,
  TENANT,
} from "./helpers";

const AGENT: Identity = {
  userId: "agent-operator",
  tenantId: TENANT,
  role: "operator",
  scopes: ["mcp:read", "mcp:write"],
};

function proposing(exceptionId: string) {
  const moves: Move[] = [
    { tool: "get_exception", args: { exceptionId } },
    { tool: "propose_action", args: { exceptionId, resolution: "reship", reason: "In stock" } },
    { say: "PROPOSED" },
  ];
  return new ScriptedProvider("mock", "test-script", (turns) => {
    return moves[turns.filter((turn) => turn.kind === "model").length] as Move;
  });
}

describe("the agent harness on the real database and approval page", () => {
  it("the agent proposes, a person confirms on the web page, and the token works once", async () => {
    const approver = (await connect(send, "demo-approver", ["mcp:read", "mcp:approve"])).access_token;
    const exceptionId = await openException();
    const task = `Review exception ${exceptionId}.`;
    const run = await runAgent({ task, identity: AGENT, store: store(), provider: proposing(exceptionId) });
    const approvalId = run.proposals[0]?.id ?? "";
    const decision = { approvalId, decision: "approve", reason: "Facts match" };

    expect(codeOf(await callTool(approver, "decide_approval", decision))).toBe("confirmation_required");
    const confirmed = { ...decision, confirmationToken: await confirmAsPerson(approvalId) };
    expect((await callTool(approver, "decide_approval", confirmed)).value.exception.status).toBe("resolved");
    expect(codeOf(await callTool(approver, "decide_approval", confirmed))).toBe("confirmation_used");

    const link = run.steps.find((step) => step.tool === "propose_action")?.audit[0];
    const event = (await events()).find((item) => item.seq === link?.seq);
    expect(event).toMatchObject({ hash: link?.hash, action: "action_proposed", actor: "agent-operator" });
  });

  it("the harness's refusals are append-only in D1, and the chain still verifies", async () => {
    const viewer = (await connect(send, "demo-viewer", ["mcp:read"])).access_token;
    const run = await runAgent({ task: "Review it.", identity: AGENT, store: store(), provider: bypassMock() });
    const refusals = (await events()).filter(
      (event) => (event.payload as { trace_id?: string }).trace_id === run.traceId,
    );

    expect(refusals.map((event) => event.target_id)).toEqual(["decide_approval", "unknown_tool"]);
    const { seq } = refusals[0] as { seq: number };
    for (const sql of [
      "UPDATE audit_log SET payload = '{}' WHERE tenant_id = ?1 AND seq = ?2",
      "DELETE FROM audit_log WHERE tenant_id = ?1 AND seq = ?2",
    ]) {
      await expect(bindings.DB.prepare(sql).bind(TENANT, seq).run()).rejects.toThrow("append-only");
    }
    const { value } = await callTool(viewer, "verify_audit_chain", { tenantId: TENANT });
    expect(value).toEqual({ valid: true, firstBadSeq: null });
  });
});
