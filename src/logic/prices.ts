/** All in micro-dollars: 1 dollar is 1,000,000. The three token prices are for 1 million tokens. */
export interface Prices {
  callPriceMicros: number;
  inputPriceMicros: number;
  /** Cheaper than input, because the AI has already read this text before. */
  cachedInputPriceMicros: number;
  /** Also the price of reasoning tokens, which are billed as output. */
  outputPriceMicros: number;
}

/**
 * What new usage costs. Each event is saved with the prices it was made at, so a change here
 * doesn't touch the usage that is already recorded.
 */
export const PRICES: Prices = {
  callPriceMicros: 1_000,
  inputPriceMicros: 2_000_000,
  cachedInputPriceMicros: 500_000,
  outputPriceMicros: 10_000_000,
};
