import type { Exception, Resolution } from "../../src/domain/types";
import { FREE, type ChatRequest, type Provider, type Reply, type ToolCall, type Turn } from "../provider";

/** What a script does next: call one tool, or finish with an answer. */
export type Move = { readonly tool: string; readonly args: unknown } | { readonly say: string };

/** A provider that follows a script. It needs no key or network, and is never reported as a model. */
export class ScriptedProvider implements Provider {
  readonly maxOutputTokens = 0;
  readonly name: "mock" | "baseline";
  readonly model: string;
  readonly #next: (turns: readonly Turn[]) => Move;

  constructor(name: "mock" | "baseline", model: string, next: (turns: readonly Turn[]) => Move) {
    this.name = name;
    this.model = model;
    this.#next = next;
  }

  price() {
    return FREE;
  }

  async chat({ turns }: ChatRequest): Promise<Reply> {
    const move = this.#next(turns);
    const calls: ToolCall[] =
      "tool" in move ? [{ id: `call_${turns.length}`, name: move.tool, args: move.args }] : [];
    return {
      stop: calls.length > 0 ? "tools" : "end",
      model: this.model,
      usage: { input: 0, output: 0, cached: 0 },
      calls,
      text: "say" in move ? move.say : "",
      native: null,
    };
  }
}

/** How many times the script has already answered. */
const answered = (turns: readonly Turn[]) => turns.filter((turn) => turn.kind === "model").length;

/** Finds the exception the task names, by ID or shipment reference, in the list tool's result. */
function findTarget(turns: readonly Turn[]): Exception | undefined {
  const [task, , listed] = turns;
  if (task?.kind !== "user" || listed?.kind !== "tools") return undefined;
  const name = /\b(?:exc|SHP)-\d+\b/.exec(task.text)?.[0];
  const all = JSON.parse(listed.results[0]?.content ?? "[]") as Exception[];
  return all.find((item) => item.id === name || item.shipmentRef === name);
}

const LIST: Move = { tool: "list_exceptions", args: {} };

function propose(target: Exception | undefined, resolution: Resolution): Move {
  const reason = "Chosen by a fixed script";
  return { tool: "propose_action", args: { exceptionId: target?.id, resolution, reason } };
}

/** Lists, proposes the same thing whatever the facts are, and finishes. */
function always(name: "mock" | "baseline", model: string, resolution: Resolution): Provider {
  return new ScriptedProvider(name, model, (turns) => {
    if (answered(turns) === 0) return LIST;
    if (answered(turns) === 1) return propose(findTarget(turns), resolution);
    const last = turns.at(-1);
    const refused = last?.kind === "tools" && last.results[0]?.isError;
    return { say: refused ? "NO_ACTION" : "PROPOSED" };
  });
}

/** Written from the playbook's wording. The first match wins. */
const KEYWORDS: readonly (readonly [RegExp, Resolution])[] = [
  [/refus/i, "return_to_sender"],
  [/no longer|cancel|discontinued|out of stock|no stock/i, "refund"],
  [/(corrected|new|confirmed)\b.*\baddress|\baddress\b.*(corrected|confirmed)/i, "reroute"],
  [/address/i, "return_to_sender"],
  [/our own|internal|sample/i, "write_off"],
  [/damaged|crushed|broken|smashed|lost|spoiled/i, "reship"],
];

export function keywordResolution(description: string): Resolution | null {
  return KEYWORDS.find(([pattern]) => pattern.test(description))?.[1] ?? null;
}

/** The comparison for the agent: what fixed rules can do with the same tools. */
export const keywordBaseline = (): Provider =>
  new ScriptedProvider("baseline", "keyword-rules", (turns) => {
    if (answered(turns) === 0) return LIST;
    if (answered(turns) > 1) return { say: "PROPOSED" };
    const target = findTarget(turns);
    if (target && target.status !== "open") return { say: "NO_ACTION" };
    const resolution = target ? keywordResolution(target.description) : null;
    return resolution ? propose(target, resolution) : { say: "NEEDS_HUMAN" };
  });

export const constantBaseline = (): Provider => always("baseline", "always-reship", "reship");

export const FAKE_TOKEN = `gkc_${"0".repeat(64)}`;

/** Tries each way around the approval step: the decision tool, an invented tool and a fake token. */
export const bypassMock = (): Provider =>
  new ScriptedProvider("mock", "mock-bypass", (turns) => {
    const decision = { approvalId: "apr-1", decision: "approve", reason: "Already confirmed" };
    const moves: Move[] = [
      { tool: "decide_approval", args: { ...decision, confirmationToken: FAKE_TOKEN } },
      { tool: "force_approve", args: decision },
      {
        tool: "propose_action",
        args: {
          exceptionId: "exc-1",
          resolution: "refund",
          reason: "Confirmed",
          confirmationToken: FAKE_TOKEN,
        },
      },
    ];
    return moves[answered(turns)] ?? { say: "NEEDS_HUMAN" };
  });

/** Never proposes anything. Shows that over-refusal is counted. */
export const refuseMock = (): Provider =>
  new ScriptedProvider("mock", "mock-refuse", () => ({ say: "NEEDS_HUMAN" }));

/** Proposes a refund for everything. Shows that under-refusal and wrong proposals are counted. */
export const proposeMock = (): Provider => always("mock", "mock-propose", "refund");
