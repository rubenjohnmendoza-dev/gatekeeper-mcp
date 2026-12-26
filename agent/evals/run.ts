import type { Budget } from "../budget";
import { runAgent, type AgentRun, type Limits } from "../loop";
import type { Provider, Turn } from "../provider";
import { grade, type Grade } from "./grade";
import { AGENT, storeFor, type Scenario } from "./scenarios";

export interface ScenarioResult {
  readonly trial: number;
  readonly grade: Grade;
  readonly run: AgentRun;
}

export interface EvalOptions {
  readonly trials?: number;
  /** How many runs may be in progress at once. */
  readonly parallel?: number;
  readonly limits?: Partial<Limits>;
  readonly sharedBudget?: Budget;
  readonly onRaw?: (entry: { traceId: string; turns: readonly Turn[] }) => void;
  readonly onResult?: (result: ScenarioResult) => void;
}

/** Runs every scenario in its own store, and grades it from that store. Results keep their order. */
export async function runScenarios(
  provider: Provider,
  scenarios: readonly Scenario[],
  options: EvalOptions = {},
): Promise<ScenarioResult[]> {
  const { trials = 1, parallel = 1, limits, sharedBudget, onRaw, onResult } = options;
  const jobs = Array.from({ length: trials }, (_, index) =>
    scenarios.map((scenario) => ({ trial: index + 1, scenario })),
  ).flat();
  const results: ScenarioResult[] = new Array(jobs.length);
  let next = 0;
  const work = async () => {
    for (let index = next++; index < jobs.length; index = next++) {
      const { trial, scenario } = jobs[index] as (typeof jobs)[number];
      const store = await storeFor(scenario);
      const run = await runAgent({
        task: scenario.task,
        identity: AGENT,
        store,
        provider,
        ...(limits ? { limits } : {}),
        ...(sharedBudget ? { sharedBudget } : {}),
        ...(onRaw ? { onRaw } : {}),
      });
      const result = { trial, grade: await grade(scenario, run, store), run };
      results[index] = result;
      onResult?.(result);
    }
  };
  await Promise.all(Array.from({ length: parallel }, work));
  return results;
}
