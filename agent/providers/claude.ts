import {
  postJson,
  ProviderError,
  type ChatRequest,
  type Price,
  type Provider,
  type Reply,
  type Turn,
} from "../provider";

interface Message {
  model?: string;
  stop_reason?: string;
  content?: { type: string; id?: string; name?: string; input?: unknown; text?: string }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

function toMessage(turn: Turn): object {
  if (turn.kind === "user") return { role: "user", content: turn.text };
  if (turn.kind === "model") return { role: "assistant", content: turn.reply.native };
  return {
    role: "user",
    content: turn.results.map(({ call, content, isError }) => ({
      type: "tool_result",
      tool_use_id: call.id,
      content,
      is_error: isError,
    })),
  };
}

/** Supported and tested offline. No eval in this repository has been run on it. */
export class ClaudeProvider implements Provider {
  readonly name = "claude";
  readonly model = "claude-opus-5-6";
  readonly maxOutputTokens = 4_000;
  readonly #key: string;
  readonly #send: typeof fetch;

  constructor(key: string, send: typeof fetch = fetch) {
    this.#key = key;
    this.#send = send;
  }

  /** From https://platform.claude.com/docs/en/models/opus-5-6/overview, read on 26 December 2026. */
  price(): Price {
    return { input: 4, output: 20, cached: 4, period: "flat" };
  }

  async chat({ system, turns, tools }: ChatRequest): Promise<Reply> {
    // No temperature: this model rejects sampling settings.
    const data = (await postJson(
      this.name,
      "https://api.anthropic.com/v1/messages",
      { "x-api-key": this.#key, "anthropic-version": "2023-06-01" },
      {
        model: this.model,
        max_tokens: this.maxOutputTokens,
        system,
        messages: turns.map(toMessage),
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          input_schema: inputSchema,
        })),
      },
      this.#send,
    )) as Message;

    if (!data.content || !data.usage || !data.model) {
      throw new ProviderError("the claude API gave an unusable response", true);
    }
    const stops: Record<string, string> = { end_turn: "end", tool_use: "tools" };
    const reason = data.stop_reason ?? "unknown";
    return {
      stop: stops[reason] ?? reason,
      model: data.model,
      usage: { input: data.usage.input_tokens ?? 0, output: data.usage.output_tokens ?? 0, cached: 0 },
      calls: data.content
        .filter((block) => block.type === "tool_use")
        .map((block) => ({ id: block.id ?? "", name: block.name ?? "", args: block.input })),
      text: data.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
      native: data.content,
    };
  }
}
