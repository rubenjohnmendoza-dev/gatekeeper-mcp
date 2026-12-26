import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT } from "../../agent/prompt";
import type { ChatRequest } from "../../agent/provider";
import { ClaudeProvider } from "../../agent/providers/claude";
import { DeepSeekProvider, deepseekPrice } from "../../agent/providers/deepseek";
import { AGENT_TOOL_SPECS } from "../../agent/toolbox";

const KEY = "test-key-not-real";

/** Answers with a fixed body and keeps what was sent. */
function api(body: unknown, status = 200) {
  const sent: { url: string; headers: Record<string, string>; body: any }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ url, headers, body: JSON.parse(String(init.body)) });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { send, sent };
}

const DEEPSEEK_REPLY = {
  model: "deepseek-flash",
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "1", type: "function", function: { name: "get_exception", arguments: '{"exceptionId":"exc-1"}' } },
          { id: "2", type: "function", function: { name: "get_exception", arguments: "{broken" } },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 900, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 640 } },
};
const CLAUDE_REPLY = {
  model: "claude-opus-5-6",
  stop_reason: "tool_use",
  content: [
    { type: "thinking", thinking: "", signature: "s" },
    { type: "tool_use", id: "1", name: "list_exceptions", input: {} },
  ],
  usage: { input_tokens: 800, output_tokens: 30 },
};
const FIRST: ChatRequest = {
  system: SYSTEM_PROMPT,
  tools: AGENT_TOOL_SPECS,
  turns: [{ kind: "user", text: "Review exc-1" }],
};

describe("DeepSeek", () => {
  it("asks for temperature 0 without thinking, and reads tool calls and cached tokens", async () => {
    const { send, sent } = api(DEEPSEEK_REPLY);
    const reply = await new DeepSeekProvider(KEY, send).chat(FIRST);
    expect(sent[0]?.body).toMatchObject({ temperature: 0, thinking: { type: "disabled" } });
    expect(sent[0]?.body.tools).toHaveLength(3);
    expect(reply).toMatchObject({
      stop: "tools",
      usage: { input: 900, output: 20, cached: 640 },
      calls: [{ args: { exceptionId: "exc-1" } }, { args: null }],
    });
  });

  it("sends its own earlier message back unchanged, followed by the results", async () => {
    const { send, sent } = api(DEEPSEEK_REPLY);
    const provider = new DeepSeekProvider(KEY, send);
    const reply = await provider.chat(FIRST);
    const results = reply.calls.map((call) => ({ call, content: "ok", isError: false }));
    await provider.chat({
      ...FIRST,
      turns: [...FIRST.turns, { kind: "model", reply }, { kind: "tools", results }],
    });
    expect(sent[1]?.body.messages.slice(2)).toEqual([
      DEEPSEEK_REPLY.choices[0]?.message,
      { role: "tool", tool_call_id: "1", content: "ok" },
      { role: "tool", tool_call_id: "2", content: "ok" },
    ]);
  });

  it("doubles the price in peak hours on weekdays only", () => {
    expect(deepseekPrice(new Date("2026-12-28T07:00:00Z")).period).toBe("peak");
    expect(deepseekPrice(new Date("2026-12-28T05:00:00Z")).period).toBe("off-peak");
    expect(deepseekPrice(new Date("2026-12-26T07:00:00Z")).period).toBe("off-peak");
  });
});

describe("Claude", () => {
  it("sends no temperature, and returns its own content unchanged with the results", async () => {
    const { send, sent } = api(CLAUDE_REPLY);
    const provider = new ClaudeProvider(KEY, send);
    const reply = await provider.chat(FIRST);
    expect(sent[0]?.body).not.toHaveProperty("temperature");
    expect(reply).toMatchObject({ stop: "tools", calls: [{ name: "list_exceptions" }] });

    const results = reply.calls.map((call) => ({ call, content: "no", isError: true }));
    await provider.chat({
      ...FIRST,
      turns: [...FIRST.turns, { kind: "model", reply }, { kind: "tools", results }],
    });
    expect(sent[1]?.body.messages.slice(1)).toEqual([
      { role: "assistant", content: CLAUDE_REPLY.content },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "1", content: "no", is_error: true }],
      },
    ]);
  });
});

describe.each([
  ["DeepSeek", (send: typeof fetch) => new DeepSeekProvider(KEY, send)],
  ["Claude", (send: typeof fetch) => new ClaudeProvider(KEY, send)],
])("%s errors", (_name, create) => {
  it.each([
    [429, true],
    [503, true],
    [401, false],
    [402, false],
  ])("status %i: retryable is %s, and the reply's text is never repeated", async (status, retryable) => {
    const { send } = api(`Invalid key ${KEY}`, status);
    const error = await create(send).chat(FIRST).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: "ProviderError", retryable });
    expect(String(error)).not.toContain(KEY);
  });

  it("treats a dropped connection and a strange body as temporary", async () => {
    const drop = (async () => {
      throw new TypeError(`fetch failed ${KEY}`);
    }) as unknown as typeof fetch;
    for (const send of [drop, api("<html>").send, api({}).send]) {
      const error = await create(send).chat(FIRST).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ name: "ProviderError", retryable: true });
      expect(String(error)).not.toContain(KEY);
    }
  });
});
