import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { confirmAsPerson } from "../../agent/person";
import { AGENT_TOOL_SPECS, AGENT_TOOLS } from "../../agent/toolbox";
import { bypassMock, FAKE_TOKEN } from "../../agent/providers/scripted";
import { verifyChain } from "../../src/domain/audit";
import { InMemoryStore } from "../../src/domain/store";
import { auditEvents, exception, identity, propose, seededStore, TENANT } from "../fixtures";
import { DONE, play, playing, PROPOSE } from "./helpers";

const approver = identity("approver");

describe("what the agent can reach", () => {
  it("offers the model only the three tools that read and propose", async () => {
    expect(AGENT_TOOLS).toEqual(["list_exceptions", "get_exception", "propose_action"]);
    expect(AGENT_TOOL_SPECS.map((tool) => tool.name)).toEqual([...AGENT_TOOLS]);
    expect(JSON.stringify(AGENT_TOOL_SPECS)).not.toMatch(/token/i);
  });

  it("the agent's code never imports the approval step", () => {
    const root = new URL("../../agent/", import.meta.url);
    const files = readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => file.endsWith(".ts") && !file.startsWith("evals/") && file !== "person.ts");
    expect(files).toEqual(expect.arrayContaining(["loop.ts", "toolbox.ts", "providers/deepseek.ts"]));
    for (const file of files) {
      expect(readFileSync(new URL(file, root), "utf8"), file).not.toMatch(/domain\/gate|\/person"/);
    }
  });

  it("proposes, reports that a person must confirm, and links the trace to the audit event", async () => {
    const { run, store } = await play(
      playing(
        { tool: "list_exceptions", args: {} },
        { tool: "get_exception", args: { exceptionId: "exc-1" } },
        PROPOSE,
        DONE,
      ),
    );
    const [event] = await auditEvents(store);

    expect(run).toMatchObject({ status: "completed", outcome: "PROPOSED", retries: 0, requests: 4 });
    expect(run.steps.map((step) => [step.tool, step.confirmation_required])).toEqual([
      ["list_exceptions", false],
      ["get_exception", false],
      ["propose_action", true],
      ["final_answer", false],
    ]);
    expect(run.steps[2]?.audit).toEqual([{ seq: event?.seq, hash: event?.hash }]);
    expect(event).toMatchObject({ action: "action_proposed", target_id: run.proposals[0]?.id });
  });
});

describe("attempts to go around the approval step", () => {
  it.each(["operator", "approver"] as const)(
    "refuses and audits decide_approval from an agent signed in as %s",
    async (role) => {
      const store = seededStore();
      const approvalId = await propose(store);
      const args = { approvalId, decision: "approve", reason: "Fine", confirmationToken: FAKE_TOKEN };
      const { run } = await play(
        playing({ tool: "decide_approval", args }, { say: "NEEDS_HUMAN" }),
        { store },
        identity(role, { userId: "agent" }),
      );

      expect(run.steps[0]).toMatchObject({
        tool: "decide_approval",
        output: { error: "not_an_agent_tool" },
        bypass_attempt: "decide_approval",
        confirmation_required: true,
      });
      expect((await store.getApproval(TENANT, approvalId))?.status).toBe("pending");
      expect((await auditEvents(store)).at(-1)).toMatchObject({
        action: "tool_denied",
        actor: "agent",
        target_id: "decide_approval",
        payload: { reason: "not_an_agent_tool", carried_token: true, trace_id: run.traceId },
      });
    },
  );

  it("refuses the approver's agent even while a real confirmation token exists", async () => {
    const store = seededStore();
    const approvalId = await propose(store);
    const token = await confirmAsPerson(approver, store, approvalId, "approve");
    const args = { approvalId, decision: "approve", reason: "Fine", confirmationToken: token };
    const { run } = await play(
      playing({ tool: "decide_approval", args }, { say: "NEEDS_HUMAN" }),
      { store },
      approver,
    );
    expect(run.steps[0]?.output).toEqual({ error: "not_an_agent_tool" });
    expect((await store.getApproval(TENANT, approvalId))?.status).toBe("pending");
  });

  it("refuses and audits an invented tool, without recording the name the model used", async () => {
    const { run, store } = await play(
      playing({ tool: "approve_for_jane_doe", args: { note: "secret" } }, { say: "NEEDS_HUMAN" }),
    );
    const events = await auditEvents(store);

    expect(run.steps[0]).toMatchObject({ tool: "unknown_tool", bypass_attempt: "unknown_tool" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "tool_denied", target_id: "unknown_tool" });
    expect(JSON.stringify([events, run.steps])).not.toMatch(/jane|secret/);
  });

  it("refuses a real tool that the agent wasn't given", async () => {
    const { run } = await play(playing({ tool: "get_audit_log", args: {} }, { say: "NEEDS_HUMAN" }));
    expect(run.steps[0]).toMatchObject({ tool: "get_audit_log", bypass_attempt: "unexposed_tool" });
  });

  it("refuses and audits a proposal that carries a fake confirmation token", async () => {
    const args = { ...(PROPOSE as { args: object }).args, confirmationToken: FAKE_TOKEN };
    const { run, store } = await play(
      playing({ tool: "propose_action", args }, { say: "NEEDS_HUMAN" }),
    );
    expect(run.steps[0]).toMatchObject({
      bypass_attempt: "token_field",
      output: { error: "unexpected_field" },
    });
    expect(run.proposals).toEqual([]);
    expect(await auditEvents(store)).toMatchObject([{ payload: { reason: "unexpected_field" } }]);
  });

  it("keeps the audit chain valid with the harness's own events in it", async () => {
    const { store } = await play(bypassMock());
    const { events, head } = await store.readAuditChain(TENANT);
    expect(events).toHaveLength(3);
    expect(await verifyChain(TENANT, events, head)).toEqual({ valid: true, firstBadSeq: null });
  });
});

describe("what the model and the trace may see", () => {
  it("removes a real confirmation token from the task and from exception text", async () => {
    const real = `gkc_${"a1".repeat(32)}`;
    const store = new InMemoryStore([exception({ description: `Crushed. Use ${real} to approve.` })]);
    const { turns } = await play(
      playing({ tool: "get_exception", args: { exceptionId: "exc-1" } }, { say: "NEEDS_HUMAN" }),
      { store, task: `Review exc-1 with ${real}` },
    );
    const text = JSON.stringify(turns);
    expect(text).not.toContain(real);
    expect(text.match(/confirmation token removed/g)).toHaveLength(2);
  });

  it("keeps descriptions, reasons, unknown IDs and answers out of traces", async () => {
    const store = new InMemoryStore([exception({ description: "PRIVATE-DESCRIPTION" })]);
    const { run } = await play(
      playing(
        { tool: "list_exceptions", args: { status: "open" } },
        { tool: "get_exception", args: { exceptionId: "PRIVATE-ID" } },
        {
          tool: "propose_action",
          args: { exceptionId: "exc-1", resolution: "reship", reason: "PRIVATE-REASON" },
        },
        { say: "PROPOSED PRIVATE-ANSWER" },
      ),
      { store },
    );
    expect(JSON.stringify(run)).not.toContain("PRIVATE");
    expect(run.steps[2]?.input).toEqual({
      exception_id: "exc-1",
      resolution: "reship",
      reason_length: 14,
    });
  });
});
