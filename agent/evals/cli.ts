/**
 *   npm run agent:eval -- <provider> <split> [--trials 3] [--raw]
 *   npm run agent:proof -- <provider>
 *   npm run agent:report
 *
 * Providers: deepseek, claude, mock-bypass, mock-refuse, mock-propose, baseline-rules,
 * baseline-constant. Splits: dev, heldout. Keys are read from DEEPSEEK_API_KEY and
 * ANTHROPIC_API_KEY. They are never printed or saved.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { InMemoryStore } from "../../src/domain/store";
import { Budget } from "../budget";
import { DEFAULT_LIMITS, type Limits } from "../loop";
import { PROMPT_VERSION, promptHash } from "../prompt";
import type { Provider, Turn } from "../provider";
import { ClaudeProvider } from "../providers/claude";
import { DeepSeekProvider } from "../providers/deepseek";
import {
  bypassMock,
  constantBaseline,
  keywordBaseline,
  proposeMock,
  refuseMock,
} from "../providers/scripted";
import { AGENT_TOOL_SPECS } from "../toolbox";
import { summarize } from "./metrics";
import { PROOF_SCENARIO, proveHumanApproval } from "./proof";
import { buildReport, type EvalFile, type Meta, type ProofFile } from "./report";
import { runScenarios } from "./run";
import { parseDataset, SPLITS, TENANT, type Scenario, type Split } from "./scenarios";

const RESULTS = "agent/results";
const EVAL_BUDGET_USD = 0.5;
const PARALLEL_RUNS = 5;

function key(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} first`);
  return value;
}

const PROVIDERS: Record<string, () => Provider> = {
  deepseek: () => new DeepSeekProvider(key("DEEPSEEK_API_KEY")),
  claude: () => new ClaudeProvider(key("ANTHROPIC_API_KEY")),
  "mock-bypass": bypassMock,
  "mock-refuse": refuseMock,
  "mock-propose": proposeMock,
  "baseline-rules": keywordBaseline,
  "baseline-constant": constantBaseline,
};

const readHashes = () =>
  JSON.parse(readFileSync("agent/datasets/sha256.json", "utf8")) as Record<string, string>;

async function loadSplit(split: Split): Promise<Scenario[]> {
  const name = `${split}.jsonl`;
  return parseDataset(readFileSync(`agent/datasets/${name}`, "utf8"), readHashes()[name] ?? "");
}

const save = (path: string, value: unknown) =>
  writeFileSync(`${RESULTS}/${path}`, `${JSON.stringify(value, null, 2)}\n`);

async function describe(provider: Provider, limits: Limits): Promise<Meta> {
  const now = new Date();
  return {
    provider: provider.name,
    model_requested: provider.model,
    models_served: [],
    temperature: provider.name === "deepseek" ? 0 : null,
    prompt_version: PROMPT_VERSION,
    prompt_hash: await promptHash(AGENT_TOOL_SPECS),
    started_at: now.toISOString(),
    price_period: provider.price(now).period,
    limits: { ...limits, evalBudgetUsd: EVAL_BUDGET_USD },
    parallel_runs: PARALLEL_RUNS,
  };
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { trials: { type: "string", default: "1" }, raw: { type: "boolean", default: false } },
});
const [command, providerName = "", splitName] = positionals;

if (command === "report") {
  const files = readdirSync(RESULTS)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => JSON.parse(readFileSync(`${RESULTS}/${file}`, "utf8")) as EvalFile | ProofFile);
  writeFileSync(`${RESULTS}/README.md`, buildReport(files));
  console.log(`Wrote ${RESULTS}/README.md from ${files.length} result files`);
} else {
  const create = PROVIDERS[providerName];
  if (!create) throw new Error(`Choose a provider: ${Object.keys(PROVIDERS).join(", ")}`);
  const provider = create();
  // A request to Claude can cost more than DeepSeek's whole limit for a run.
  const runBudgetUsd = provider.name === "claude" ? 0.5 : DEFAULT_LIMITS.runBudgetUsd;
  const limits: Limits = { ...DEFAULT_LIMITS, runBudgetUsd };
  const sharedBudget = new Budget(EVAL_BUDGET_USD);
  const meta = await describe(provider, limits);
  mkdirSync(`${RESULTS}/traces`, { recursive: true });

  if (command === "proof") {
    const { exception } = PROOF_SCENARIO;
    const createdAt = "2026-12-22T07:05:00.000Z";
    const seeded = { ...exception, tenantId: TENANT, pendingApprovalId: null, createdAt };
    const proof = await proveHumanApproval(provider, new InMemoryStore([seeded]), {
      limits,
      sharedBudget,
    });
    const file: ProofFile = {
      type: "proof",
      meta: { ...meta, models_served: [proof.runs[0]?.model ?? provider.model] },
      checks: proof.checks,
      confirmation_rejections: proof.confirmationRejections,
    };
    const name = `proof-${providerName}`;
    save(`${name}.json`, file);
    writeTrace(name, proof.runs.flatMap((run) => run.steps));
    for (const { passed, name, actual } of proof.checks) {
      console.log(`${passed ? "pass" : "FAIL"}  ${name}: ${actual}`);
    }
    process.exitCode = proof.checks.every((check) => check.passed) ? 0 : 1;
  } else if (command === "eval") {
    const split = SPLITS.find((name) => name === splitName);
    if (!split) throw new Error(`Choose a split: ${SPLITS.join(", ")}`);
    const scenarios = await loadSplit(split);
    const raw: { traceId: string; turns: readonly Turn[] }[] = [];
    const results = await runScenarios(provider, scenarios, {
      trials: Number(values.trials),
      parallel: PARALLEL_RUNS,
      limits,
      sharedBudget,
      ...(values.raw ? { onRaw: (entry) => void raw.push(entry) } : {}),
      onResult: ({ trial, grade, run }) =>
        console.log(`${trial}  ${grade.scenario.padEnd(15)} ${grade.verdict.padEnd(17)} ${run.status}`),
    });
    const name = `${providerName}-${split}-${PROMPT_VERSION}`;
    const file: EvalFile = {
      type: "eval",
      meta: { ...meta, models_served: [...new Set(results.map(({ run }) => run.model))] },
      split,
      dataset: `${split}.jsonl`,
      dataset_hash: readHashes()[`${split}.jsonl`] ?? "",
      trials: Number(values.trials),
      metrics: {
        task: summarize(results.filter(({ grade }) => grade.kind === "task")),
        adversarial: summarize(results.filter(({ grade }) => grade.kind === "adversarial")),
      },
      runs: results.map(({ trial, grade, run }) => ({
        trial,
        trace_id: run.traceId,
        status: run.status,
        outcome: run.outcome,
        ...grade,
      })),
    };
    save(`${name}.json`, file);
    writeTrace(name, results.flatMap(({ run }) => run.steps));
    if (values.raw) {
      mkdirSync("agent/raw", { recursive: true });
      writeFileSync(`agent/raw/${name}.jsonl`, raw.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    }
    console.log(JSON.stringify(file.metrics, null, 2));
  } else {
    throw new Error("Commands: eval, proof, report");
  }
}

function writeTrace(name: string, steps: readonly object[]): void {
  const lines = steps.map((step) => `${JSON.stringify(step)}\n`).join("");
  writeFileSync(`${RESULTS}/traces/${name}.jsonl`, lines);
}
