/**
 * One small interface over several LLM APIs, so the loop isn't tied to a vendor.
 *
 * It follows the pattern of the Python layer in Project 2 of the portfolio. Importing that one
 * would mean running Python from this repository, so the interface is repeated here instead.
 */

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: object;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** null if the model's arguments weren't valid JSON. */
  readonly args: unknown;
}

export interface ToolReply {
  readonly call: ToolCall;
  readonly content: string;
  readonly isError: boolean;
}

/** `input` counts every prompt token. `cached` is the part billed at the lower rate. */
export interface Usage {
  readonly input: number;
  readonly output: number;
  readonly cached: number;
}

export interface Reply {
  /** "end", "tools", or the vendor's own word for an early stop. */
  readonly stop: string;
  /** The model the API says it used, which can differ from the one requested. */
  readonly model: string;
  readonly usage: Usage;
  readonly calls: readonly ToolCall[];
  readonly text: string;
  /** The vendor's own message, sent back unchanged on the next turn. */
  readonly native: unknown;
}

/** Text from us, a reply from the model, or the results of its tool calls. */
export type Turn =
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "model"; readonly reply: Reply }
  | { readonly kind: "tools"; readonly results: readonly ToolReply[] };

export interface ChatRequest {
  readonly system: string;
  readonly turns: readonly Turn[];
  readonly tools: readonly ToolSpec[];
}

/** US dollars per million tokens. */
export interface Price {
  readonly input: number;
  readonly output: number;
  readonly cached: number;
  readonly period: "peak" | "off-peak" | "flat";
}

/** Only "deepseek" and "claude" are language models. The others are scripts. */
export type ProviderName = "deepseek" | "claude" | "mock" | "baseline";

export interface Provider {
  readonly name: ProviderName;
  readonly model: string;
  readonly maxOutputTokens: number;
  price(now: Date): Price;
  chat(request: ChatRequest): Promise<Reply>;
}

/** The message is always ours. A vendor's text could repeat part of a key. */
export class ProviderError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "ProviderError";
    this.retryable = retryable;
  }
}

export const FREE: Price = { input: 0, output: 0, cached: 0, period: "flat" };

export function costOf(usage: Usage, price: Price): number {
  const fresh = usage.input - usage.cached;
  return (fresh * price.input + usage.cached * price.cached + usage.output * price.output) / 1e6;
}

const TIMEOUT_MS = 60_000;

/** Posts JSON and returns the parsed reply, or throws a ProviderError with nothing from the body. */
export async function postJson(
  name: ProviderName,
  url: string,
  headers: Record<string, string>,
  body: object,
  send: typeof fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await send(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ProviderError(`could not reach the ${name} API`, true);
  }
  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new ProviderError(`${name} API error ${response.status}`, retryable);
  }
  try {
    return await response.json();
  } catch {
    throw new ProviderError(`the ${name} API gave an unusable response`, true);
  }
}
