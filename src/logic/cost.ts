import type { Prices } from "./prices.js";

/** One request, or everything that was used at the same prices. */
export interface BillableUsage {
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

const TOKENS_PER_PRICE = 1_000_000;

/**
 * Each type of token has its own price, so the types are never added together first. The sum stays
 * a whole number until the end, and is rounded only once. Half a micro-dollar rounds up.
 */
export function costMicros(usage: BillableUsage, prices: Prices): number {
  // In millionths of a micro-dollar. A full Pro allowance is about 20 trillion of these, and
  // whole numbers are exact up to 9,000 trillion.
  const exact =
    usage.calls * prices.callPriceMicros * TOKENS_PER_PRICE +
    usage.inputTokens * prices.inputPriceMicros +
    usage.cachedInputTokens * prices.cachedInputPriceMicros +
    (usage.outputTokens + usage.reasoningTokens) * prices.outputPriceMicros;
  return Math.round(exact / TOKENS_PER_PRICE);
}
