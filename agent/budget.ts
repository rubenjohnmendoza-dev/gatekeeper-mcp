import type { Price } from "./provider";

/** Tokens a chat format adds around the text we send. Generous on purpose. */
const FORMAT_MARGIN = 1_000;

/**
 * The most a request could cost. A token is at least one byte of UTF-8, so the byte count is
 * never below the token count.
 */
export function worstCaseCost(requestJson: string, maxOutputTokens: number, price: Price): number {
  const inputTokens = new TextEncoder().encode(requestJson).length + FORMAT_MARGIN;
  return (inputTokens * price.input + maxOutputTokens * price.output) / 1e6;
}

/** A hard limit in US dollars. A request that could pass it is never sent. */
export class Budget {
  readonly limitUsd: number;
  #spent = 0;

  constructor(limitUsd: number) {
    this.limitUsd = limitUsd;
  }

  get spentUsd(): number {
    return this.#spent;
  }

  allows(worstCaseUsd: number): boolean {
    return this.#spent + worstCaseUsd <= this.limitUsd;
  }

  /** Sets the worst case aside before sending, so that runs at the same time can't pass the limit together. */
  reserve(worstCaseUsd: number): void {
    this.#spent += worstCaseUsd;
  }

  /** Replaces the worst case with the real cost. A failed request never settles: its cost is unknown. */
  settle(worstCaseUsd: number, costUsd: number): void {
    this.#spent += costUsd - worstCaseUsd;
  }
}
