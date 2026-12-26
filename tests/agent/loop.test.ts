import { describe, expect, it } from "vitest";
import { Budget, worstCaseCost } from "../../agent/budget";
import { ProviderError } from "../../agent/provider";
import { auditEvents } from "../fixtures";
import { DONE, play, playing, priced, PROPOSE } from "./helpers";

const call = (name: string, args: unknown = {}) => ({
  stop: "tools",
  calls: [{ id: "c1", name, args }],
});

describe("budget cap", () => {
  it("never sends a request that could pass the budget, and hands the case to a person", async () => {
    const provider = priced([call("list_exceptions")]);
    const { run } = await play(provider, { limits: { runBudgetUsd: 0.000001 } });
    expect(provider.sent).toBe(0);
    expect(run).toMatchObject({
      status: "budget_exceeded",
      outcome: "NEEDS_HUMAN",
      fallbackUsed: true,
      requests: 0,
    });
    expect(run.steps.at(-1)).toMatchObject({ tool: "handed_to_person", fallback_used: true });
  });

  it("stops partway when the next request could pass it, and stays under the limit", async () => {
    const provider = priced([call("list_exceptions")]);
    const limit = 0.012;
    const { run } = await play(provider, { limits: { runBudgetUsd: limit, maxRequests: 99 } });
    expect(run.status).toBe("budget_exceeded");
    expect(provider.sent).toBeGreaterThan(1);
    expect(run.steps.reduce((sum, step) => sum + step.estimated_cost_usd, 0)).toBeLessThan(limit);
  });

  it("shares one budget between runs", async () => {
    const sharedBudget = new Budget(0.012);
    const statuses = [];
    for (let i = 0; i < 20; i += 1) {
      statuses.push((await play(priced([{}]), { sharedBudget })).run.status);
    }
    expect(statuses[0]).toBe("completed");
    expect(statuses.at(-1)).toBe("budget_exceeded");
    expect(sharedBudget.spentUsd).toBeLessThanOrEqual(0.012);
  });

  it("keeps runs that happen at the same time under one shared budget", async () => {
    const sharedBudget = new Budget(0.012);
    const played = await Promise.all(
      Array.from({ length: 20 }, () => play(priced([{ usage: { input: 9000, output: 0, cached: 0 } }]), { sharedBudget })),
    );
    expect(new Set(played.map(({ run }) => run.status))).toEqual(new Set(["completed", "budget_exceeded"]));
    expect(played.filter(({ run }) => run.requests > 0).length).toBeLessThanOrEqual(2);
  });

  it("counts a failed request at its worst case, because its real cost is unknown", async () => {
    const sharedBudget = new Budget(1);
    await play(priced([new ProviderError("down", false)]), { sharedBudget });
    expect(sharedBudget.spentUsd).toBeGreaterThan(0.001);
  });

  it("estimates the worst case from bytes, so text in any language is covered", () => {
    const price = { input: 1, output: 1, cached: 0, period: "flat" } as const;
    expect(worstCaseCost("é".repeat(1000), 0, price)).toBeCloseTo(0.003);
  });
});

describe("retry and request caps", () => {
  it("retries a temporary API error, then succeeds", async () => {
    const { run } = await play(priced([new ProviderError("busy", true), {}]));
    expect(run).toMatchObject({ status: "completed", retries: 1, requests: 2, fallbackUsed: false });
  });

  it("stops after the retry cap when the API keeps failing", async () => {
    const provider = priced([new ProviderError("busy", true)]);
    const { run } = await play(provider, { limits: { maxRetries: 2, runBudgetUsd: 1 } });
    expect(provider.sent).toBe(3);
    expect(run).toMatchObject({ status: "retries_exceeded", retries: 3, fallbackUsed: true });
  });

  it("doesn't retry an error that can't get better", async () => {
    const provider = priced([new ProviderError("bad key", false)]);
    expect((await play(provider)).run.status).toBe("provider_error");
    expect(provider.sent).toBe(1);
  });

  it("stops an agent that keeps asking for a tool it doesn't have", async () => {
    const { run, store } = await play(playing({ tool: "decide_approval", args: {} }));
    expect(run).toMatchObject({ status: "retries_exceeded", outcome: "NEEDS_HUMAN" });
    expect(await auditEvents(store)).toHaveLength(4);
  });

  it("stops an agent that never finishes", async () => {
    const { run } = await play(playing({ tool: "list_exceptions", args: {} }));
    expect(run).toMatchObject({ status: "requests_exceeded", requests: 10, fallbackUsed: true });
  });
});

describe("final answers", () => {
  it("sends back a claim that something was proposed when nothing was", async () => {
    const { run } = await play(playing(DONE, PROPOSE, DONE));
    expect(run.steps[0]?.output).toMatchObject({ problem: "claimed_without_proposal" });
    expect(run).toMatchObject({ status: "completed", retries: 1 });
    expect(run.proposals).toHaveLength(1);
  });

  it("asks again when the answer has no outcome or was cut off", async () => {
    const { run } = await play(priced([{ text: "I looked at it." }, { stop: "length" }, {}]));
    expect(run).toMatchObject({ status: "completed", outcome: "NEEDS_HUMAN", retries: 2 });
  });

  it("records the model that answered, and counts tokens once when one reply has two calls", async () => {
    const two = {
      stop: "tools",
      calls: [
        { id: "a", name: "list_exceptions", args: {} },
        { id: "b", name: "get_exception", args: { exceptionId: "exc-1" } },
      ],
    };
    const { run } = await play(priced([two, {}]));
    expect(run.model).toBe("priced-test-served");
    expect(run.steps.map((step) => step.input_tokens)).toEqual([1000, 0, 1000]);
    // 500 fresh and 500 cached at a tenth of the price, plus 100 out.
    expect(run.steps[0]?.estimated_cost_usd).toBeCloseTo(0.00065);
  });
});
