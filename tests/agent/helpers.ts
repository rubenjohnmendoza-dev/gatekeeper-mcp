import { runAgent, type AgentOptions, type AgentRun } from "../../agent/loop";
import type { Provider, Reply, Turn } from "../../agent/provider";
import { ScriptedProvider, type Move } from "../../agent/providers/scripted";
import type { Store } from "../../src/domain/store";
import type { Identity } from "../../src/domain/types";
import { identity, seededStore } from "../fixtures";

/** Plays a fixed list of moves, then repeats the last one. */
export function playing(...moves: Move[]): Provider {
  return new ScriptedProvider("mock", "test-script", (turns) => {
    const done = turns.filter((turn) => turn.kind === "model").length;
    return moves[Math.min(done, moves.length - 1)] as Move;
  });
}

export const PROPOSE: Move = {
  tool: "propose_action",
  args: { exceptionId: "exc-1", resolution: "reship", reason: "Stock is available" },
};
export const DONE: Move = { say: "PROPOSED\nA reship is waiting for approval." };

export interface Played {
  readonly run: AgentRun;
  readonly store: Store;
  /** Everything the model was sent and answered. */
  readonly turns: readonly Turn[];
}

export async function play(
  provider: Provider,
  options: Partial<AgentOptions> = {},
  caller: Identity = identity("operator"),
): Promise<Played> {
  const store = options.store ?? seededStore();
  let turns: readonly Turn[] = [];
  const run = await runAgent({
    task: "Review exception exc-1.",
    identity: caller,
    provider,
    sleep: async () => {},
    onRaw: (entry) => void (turns = entry.turns),
    ...options,
    store,
  });
  return { run, store, turns };
}

/** A provider with a real price, whose replies are given in full. */
export function priced(replies: (Partial<Reply> | Error)[], output = 100): Provider & { sent: number } {
  return {
    name: "deepseek",
    model: "priced-test",
    maxOutputTokens: output,
    sent: 0,
    price: () => ({ input: 1, output: 1, cached: 0.1, period: "flat" }),
    async chat() {
      const next = replies[Math.min(this.sent, replies.length - 1)];
      this.sent += 1;
      if (next instanceof Error) throw next;
      return {
        stop: "end",
        model: "priced-test-served",
        usage: { input: 1000, output: 100, cached: 500 },
        calls: [],
        text: "NEEDS_HUMAN",
        native: null,
        ...next,
      };
    },
  };
}
