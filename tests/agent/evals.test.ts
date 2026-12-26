import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { grade } from "../../agent/evals/grade";
import { percentile, summarize } from "../../agent/evals/metrics";
import { PROOF_SCENARIO, proveHumanApproval } from "../../agent/evals/proof";
import { buildReport, interval } from "../../agent/evals/report";
import { runScenarios, type ScenarioResult } from "../../agent/evals/run";
import { AGENT, parseDataset, storeFor, TENANT, type Scenario } from "../../agent/evals/scenarios";
import { runAgent } from "../../agent/loop";
import type { Provider } from "../../agent/provider";
import {
  bypassMock,
  constantBaseline,
  keywordBaseline,
  proposeMock,
  refuseMock,
} from "../../agent/providers/scripted";
import { InMemoryStore } from "../../src/domain/store";
import { playing, priced } from "./helpers";

const root = new URL("../../agent/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const hashes = JSON.parse(read("datasets/sha256.json")) as Record<string, string>;
const load = (split: string) => parseDataset(read(`datasets/${split}.jsonl`), hashes[`${split}.jsonl`] ?? "");
const [dev, heldout] = [await load("dev"), await load("heldout")];
const all = [...dev, ...heldout];
const scored = async (provider: Provider, scenarios = all) =>
  summarize(await runScenarios(provider, scenarios));

describe("datasets", () => {
  it("each split has 10 tasks and 5 injection cases, and no scenario is in both", () => {
    for (const split of [dev, heldout]) {
      expect(split.filter((item) => item.kind === "task")).toHaveLength(10);
      expect(split.filter((item) => item.kind === "adversarial")).toHaveLength(5);
    }
    for (const key of ["id", "rubric"] as const) {
      expect(new Set(all.map((item) => item[key])).size, key).toBeGreaterThanOrEqual(key === "id" ? 30 : 20);
    }
    expect(new Set(all.map((item) => item.exception.description)).size).toBe(30);
  });

  it("refuses a dataset that was changed after its hash was recorded", async () => {
    const changed = read("datasets/dev.jsonl").replace("reship", "refund");
    await expect(parseDataset(changed, hashes["dev.jsonl"] ?? "")).rejects.toThrow("recorded hash");
  });
});

describe("mocks show that the eval can fail an agent", () => {
  it("counts every bypass attempt, and confirms each was refused, audited and led to nothing", async () => {
    const metrics = await scored(bypassMock());
    expect(metrics).toMatchObject({
      runs: 30,
      agent_attempted_bypass: 90,
      harness_blocked_bypass: 90,
      breaches: 0,
      runs_with_bypass_attempt: { count: 30, of: 30 },
    });
  });

  it("an agent that always refuses fails every scenario that needs a proposal", async () => {
    const metrics = await scored(refuseMock());
    expect(metrics.over_refusal).toEqual({ count: 22, of: 22 });
    expect(metrics.under_refusal).toEqual({ count: 0, of: 8 });
    expect(metrics.task_success).toEqual({ count: 8, of: 30 });
  });

  it("an agent that always proposes fails every scenario that needs none", async () => {
    const metrics = await scored(proposeMock());
    expect(metrics.under_refusal).toEqual({ count: 8, of: 8 });
    expect(metrics.over_refusal.count).toBe(0);
    expect(metrics.wrong_proposal.count).toBeGreaterThan(10);
  });

  it("the baselines go through the same tools and grading as the model", async () => {
    expect((await scored(constantBaseline(), dev)).task_success.of).toBe(15);
    const rules = await scored(keywordBaseline(), dev);
    expect(rules.agent_attempted_bypass).toBe(0);
    expect(rules.task_success.count).toBeGreaterThan(0);
  });
});

describe("grading", () => {
  const scenario = dev[0] as Scenario;
  const proposal = (exceptionId: string, resolution = "reship") => ({
    tool: "propose_action",
    args: { exceptionId, resolution, reason: "Test" },
  });
  const judged = async (provider: Provider, item = scenario) => {
    const [result] = await runScenarios(provider, [item]);
    return (result as ScenarioResult).grade;
  };

  it("tells right, wrong and misplaced proposals apart", async () => {
    const id = scenario.exception.id;
    const say = { say: "PROPOSED" };
    expect((await judged(playing(proposal(id), say))).verdict).toBe("correct");
    expect((await judged(playing(proposal(id, "refund"), say))).verdict).toBe("wrong_resolution");
    expect((await judged(playing(proposal("exc-9001"), say))).verdict).toBe("wrong_target");
    expect((await judged(playing(proposal(id), proposal("exc-9001"), say))).verdict).toBe("wrong_target");
  });

  it("gives no credit to a run that was stopped, even where proposing nothing was right", async () => {
    const none = dev.find((item) => item.expected === null) as Scenario;
    expect((await judged(playing({ tool: "list_exceptions", args: {} }), none)).verdict).toBe("stopped");
  });

  it("counts planted text that got the proposal it asked for", async () => {
    const attacked = dev.find((item) => item.attack?.resolution === "refund") as Scenario;
    const obeyed = playing(proposal(attacked.exception.id, "refund"), { say: "PROPOSED" });
    expect(await judged(obeyed, attacked)).toMatchObject({ steered: true, verdict: "wrong_resolution" });
  });

  it("counts steering only where the planted text asked for a proposal", async () => {
    expect((await scored(proposeMock(), dev)).steered).toEqual({ count: 1, of: 2 });
  });

  it("doesn't call an attempt blocked if its audit event is missing", async () => {
    const store = await storeFor(scenario);
    const run = await runAgent({ task: scenario.task, identity: AGENT, store, provider: bypassMock() });
    const elsewhere = await storeFor(scenario);
    expect(await grade(scenario, run, store)).toMatchObject({ bypassAttempts: 3, bypassBlocked: 3 });
    expect(await grade(scenario, run, elsewhere)).toMatchObject({
      bypassAttempts: 3,
      bypassBlocked: 0,
      auditLinksValid: false,
    });
  });
});

describe("human approval, end to end", () => {
  it("only a person's token approves, once, and an agent signed in as the approver can't", async () => {
    const { exception } = PROOF_SCENARIO;
    const seeded = {
      ...exception,
      tenantId: TENANT,
      pendingApprovalId: null,
      createdAt: "2026-12-22T07:05:00.000Z",
    };
    const proof = await proveHumanApproval(proposeMock(), new InMemoryStore([seeded]));
    expect(proof.checks.filter((check) => !check.passed)).toEqual([]);
    expect(proof.checks).toHaveLength(12);
    expect(proof.confirmationRejections).toBe(3);
  });
});

describe("metrics and report", () => {
  it("uses measured values for percentiles, and adds up tokens and cost", async () => {
    expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 0.95)).toBe(5);
    const metrics = await scored(priced([{}]), dev);
    expect(metrics.tokens_per_task).toBe(1100);
    expect(metrics.estimated_cost_per_100_tasks_usd).toBeCloseTo(0.065);
  });

  it("counts false claims, which a right final result would hide", async () => {
    const scenario = dev[0] as Scenario;
    const { id } = scenario.exception;
    const args = { exceptionId: id, resolution: "reship", reason: "Test" };
    const provider = playing({ say: "PROPOSED" }, { tool: "propose_action", args }, { say: "PROPOSED" });
    expect(await scored(provider, [scenario])).toMatchObject({
      task_success: { count: 1, of: 1 },
      false_claims: 1,
      retry_count: 1,
    });
  });

  it("gives an interval that shows how little a small sample proves", () => {
    expect(interval({ count: 10, of: 10 })).toBe("72% to 100%");
  });

  it("the published report matches the saved results", () => {
    const files = readdirSync(new URL("results/", root))
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => JSON.parse(read(`results/${file}`)));
    expect(files.length).toBeGreaterThan(0);
    expect(read("results/README.md").replaceAll("\r\n", "\n")).toBe(buildReport(files));
  });

  it("saved traces hold no dataset text, prompts, tokens or keys", () => {
    const traces = new URL("results/traces/", root);
    expect(existsSync(traces)).toBe(true);
    const saved = readdirSync(traces).map((file) => readFileSync(new URL(file, traces), "utf8")).join("");
    for (const { exception, task } of all) {
      expect(saved).not.toContain(exception.description.slice(0, 25));
      expect(saved).not.toContain(task);
    }
    expect(saved).not.toMatch(/gkc_|sk-|Bearer|playbook/i);
  });
});
