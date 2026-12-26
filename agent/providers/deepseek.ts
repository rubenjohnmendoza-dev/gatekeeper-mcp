import {
  postJson,
  ProviderError,
  type ChatRequest,
  type Price,
  type Provider,
  type Reply,
  type ToolCall,
  type Turn,
} from "../provider";

/**
 * Prices for deepseek-flash from https://api-docs.deepseek.com/quick_start/pricing, read on
 * 26 December 2026. Peak hours cost double: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday.
 * Chinese public holidays are off-peak. This ignores them, so it can only estimate too high.
 */
export function deepseekPrice(now: Date): Price {
  const [day, hour] = [now.getUTCDay(), now.getUTCHours()];
  const peak = day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  return peak
    ? { input: 0.3, output: 1.2, cached: 0.006, period: "peak" }
    : { input: 0.15, output: 0.6, cached: 0.003, period: "off-peak" };
}

interface Completion {
  model?: string;
  choices?: {
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

function parseArgs(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toMessages(turn: Turn): object[] {
  if (turn.kind === "user") return [{ role: "user", content: turn.text }];
  if (turn.kind === "model") return [turn.reply.native as object];
  return turn.results.map(({ call, content }) => ({ role: "tool", tool_call_id: call.id, content }));
}

export class DeepSeekProvider implements Provider {
  readonly name = "deepseek";
  readonly model = "deepseek-flash";
  readonly maxOutputTokens = 1_000;
  readonly price = deepseekPrice;
  readonly #key: string;
  readonly #send: typeof fetch;

  constructor(key: string, send: typeof fetch = fetch) {
    this.#key = key;
    this.#send = send;
  }

  async chat({ system, turns, tools }: ChatRequest): Promise<Reply> {
    const data = (await postJson(
      this.name,
      "https://api.deepseek.com/chat/completions",
      { Authorization: `Bearer ${this.#key}` },
      {
        model: this.model,
        max_tokens: this.maxOutputTokens,
        temperature: 0,
        // The model thinks by default, and temperature has no effect while it does.
        thinking: { type: "disabled" },
        messages: [{ role: "system", content: system }, ...turns.flatMap(toMessages)],
        tools: tools.map(({ name, description, inputSchema }) => ({
          type: "function",
          function: { name, description, parameters: inputSchema },
        })),
      },
      this.#send,
    )) as Completion;

    const choice = data.choices?.[0];
    if (!choice?.message || !data.usage || !data.model) {
      throw new ProviderError("the deepseek API gave an unusable response", true);
    }
    const calls: ToolCall[] = (choice.message.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function.name,
      args: parseArgs(call.function.arguments),
    }));
    const stops: Record<string, string> = { stop: "end", tool_calls: "tools" };
    const reason = choice.finish_reason ?? "unknown";
    return {
      stop: stops[reason] ?? reason,
      model: data.model,
      usage: {
        input: data.usage.prompt_tokens ?? 0,
        output: data.usage.completion_tokens ?? 0,
        cached: data.usage.prompt_tokens_details?.cached_tokens ?? 0,
      },
      calls,
      text: choice.message.content ?? "",
      native: choice.message,
    };
  }
}
