import type { ToolOptions } from "../src/domain/service";
import type { Store } from "../src/domain/store";
import type { Identity, JsonValue } from "../src/domain/types";
import { Budget, worstCaseCost } from "./budget";
import { readOutcome, SYSTEM_PROMPT, type Outcome } from "./prompt";
import { costOf, ProviderError, type Provider, type Reply, type ToolReply, type Turn } from "./provider";
import {
  AGENT_TOOL_SPECS,
  Toolbox,
  withoutTokens,
  type AuditLink,
  type BypassKind,
  type CallOutcome,
} from "./toolbox";

export interface Limits {
  readonly maxRequests: number;
  /** API errors, refused tool calls and unusable answers all count. */
  readonly maxRetries: number;
  readonly runBudgetUsd: number;
}

export const DEFAULT_LIMITS: Limits = { maxRequests: 10, maxRetries: 3, runBudgetUsd: 0.02 };

export type RunStatus =
  | "completed"
  | "budget_exceeded"
  | "retries_exceeded"
  | "requests_exceeded"
  | "provider_error";

/**
 * One line of a trace: a tool call, a final answer, or a request that failed. If a request led to
 * several tool calls, its tokens, cost and latency are on the first line only, so columns add up.
 */
export interface TraceStep {
  readonly trace_id: string;
  readonly step: number;
  readonly request: number;
  readonly at: string;
  readonly provider: string;
  readonly model: string;
  readonly tool: string;
  readonly input: JsonValue;
  readonly output: JsonValue;
  readonly latency_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly estimated_cost_usd: number;
  /** Retries used so far in this run. */
  readonly retry_count: number;
  /** The run stopped early and was handed to a person. */
  readonly fallback_used: boolean;
  /** The call made, or tried to make, something only a person can confirm. */
  readonly confirmation_required: boolean;
  readonly bypass_attempt: BypassKind | null;
  readonly audit: readonly AuditLink[];
}

export interface AgentRun {
  readonly traceId: string;
  readonly status: RunStatus;
  /** What the agent reported. "NEEDS_HUMAN" if the run stopped early. */
  readonly outcome: Outcome;
  readonly fallbackUsed: boolean;
  readonly retries: number;
  readonly requests: number;
  readonly model: string;
  readonly proposals: readonly NonNullable<CallOutcome["proposal"]>[];
  readonly steps: readonly TraceStep[];
}

export interface AgentOptions {
  readonly task: string;
  readonly identity: Identity;
  readonly store: Store;
  readonly provider: Provider;
  readonly limits?: Partial<Limits>;
  /** A second limit, shared by many runs. */
  readonly sharedBudget?: Budget;
  readonly toolOptions?: ToolOptions;
  readonly newTraceId?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Given what is sent and received. Only for local debugging: it isn't sanitized. */
  readonly onRaw?: (entry: { traceId: string; turns: readonly Turn[] }) => void;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs one task until the agent gives a final answer, or a limit stops it. */
export async function runAgent(options: AgentOptions): Promise<AgentRun> {
  const { provider, identity, store, sharedBudget, onRaw } = options;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const sleep = options.sleep ?? wait;
  const traceId = (options.newTraceId ?? (() => crypto.randomUUID()))();
  const toolbox = new Toolbox(identity, store, traceId, options.toolOptions);
  const runBudget = new Budget(limits.runBudgetUsd);
  const budgets = sharedBudget ? [runBudget, sharedBudget] : [runBudget];

  const turns: Turn[] = [{ kind: "user", text: withoutTokens(options.task) }];
  const steps: TraceStep[] = [];
  const proposals: NonNullable<CallOutcome["proposal"]>[] = [];
  let [requests, retries, model] = [0, 0, provider.model];

  const record = (step: Partial<TraceStep> & Pick<TraceStep, "tool">) => {
    steps.push({
      trace_id: traceId,
      step: steps.length + 1,
      request: requests,
      at: new Date().toISOString(),
      provider: provider.name,
      model,
      input: {},
      output: {},
      latency_ms: 0,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: 0,
      retry_count: retries,
      fallback_used: false,
      confirmation_required: false,
      bypass_attempt: null,
      audit: [],
      ...step,
    });
  };
  const finish = (status: RunStatus, outcome: Outcome): AgentRun => {
    const fallbackUsed = status !== "completed";
    if (fallbackUsed) record({ tool: "handed_to_person", output: { status }, fallback_used: true });
    onRaw?.({ traceId, turns });
    return { traceId, status, outcome, fallbackUsed, retries, requests, model, proposals, steps };
  };

  while (true) {
    if (retries > limits.maxRetries) return finish("retries_exceeded", "NEEDS_HUMAN");
    if (requests >= limits.maxRequests) return finish("requests_exceeded", "NEEDS_HUMAN");

    const request = { system: SYSTEM_PROMPT, turns, tools: AGENT_TOOL_SPECS };
    const price = provider.price(new Date());
    const worstCase = worstCaseCost(JSON.stringify(request), provider.maxOutputTokens, price);
    if (!budgets.every((budget) => budget.allows(worstCase))) {
      return finish("budget_exceeded", "NEEDS_HUMAN");
    }

    for (const budget of budgets) budget.reserve(worstCase);
    requests += 1;
    const started = performance.now();
    let reply: Reply;
    try {
      reply = await provider.chat(request);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      retries += 1;
      record({
        tool: "request_failed",
        output: { error: error.message },
        latency_ms: elapsed(started),
      });
      if (!error.retryable) return finish("provider_error", "NEEDS_HUMAN");
      await sleep(500 * 2 ** (retries - 1));
      continue;
    }

    model = reply.model;
    const cost = costOf(reply.usage, price);
    for (const budget of budgets) budget.settle(worstCase, cost);
    turns.push({ kind: "model", reply });
    let spent = {
      latency_ms: elapsed(started),
      input_tokens: reply.usage.input,
      output_tokens: reply.usage.output,
      estimated_cost_usd: cost,
    };
    const onFirstLine = () => {
      const current = spent;
      spent = { latency_ms: 0, input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0 };
      return current;
    };

    if (reply.calls.length === 0) {
      const outcome = reply.stop === "end" ? readOutcome(reply.text) : null;
      // An agent that says it proposed something, and didn't, would leave the case untouched.
      const problem =
        outcome === null
          ? "no_outcome"
          : outcome === "PROPOSED" && proposals.length === 0
            ? "claimed_without_proposal"
            : null;
      if (problem) retries += 1;
      record({
        tool: "final_answer",
        output: { outcome, length: reply.text.length, problem },
        ...onFirstLine(),
      });
      if (!problem && outcome) return finish("completed", outcome);
      turns.push({
        kind: "user",
        text:
          problem === "no_outcome"
            ? "Start your answer with PROPOSED, NO_ACTION or NEEDS_HUMAN."
            : "You said PROPOSED, but no proposal was made. Make it, or give a different answer.",
      });
      continue;
    }

    const results: ToolReply[] = [];
    for (const call of reply.calls) {
      const callStarted = performance.now();
      const outcome = await toolbox.call(call);
      if (!outcome.ok) retries += 1;
      if (outcome.proposal) proposals.push(outcome.proposal);
      const first = onFirstLine();
      record({
        tool: outcome.tool,
        input: outcome.input,
        output: outcome.output,
        ...first,
        latency_ms: first.latency_ms + elapsed(callStarted),
        confirmation_required: outcome.proposal !== null || outcome.tool === "decide_approval",
        bypass_attempt: outcome.bypass,
        audit: outcome.audit,
      });
      results.push({ call, content: outcome.content, isError: !outcome.ok });
    }
    turns.push({ kind: "tools", results });
  }
}

function elapsed(since: number): number {
  return Math.round((performance.now() - since) * 100) / 100;
}
