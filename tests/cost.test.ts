import { describe, expect, it } from "vitest";
import { costMicros, totalCostMicros } from "../src/logic/cost.js";
import { PRICES } from "../src/logic/prices.js";

/**
 * The pinned tests. Every expected cost is a number I worked out by hand, and not with the prices
 * from the code. So a changed price or a broken rule can't change the expected number with it.
 */

const NOTHING = {
  calls: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

const cost = (usage: Partial<typeof NOTHING>, prices = PRICES) =>
  costMicros({ ...NOTHING, ...usage }, prices);

describe("the price list", () => {
  it("is pinned, so a price can't change by accident", () => {
    expect(PRICES).toEqual({
      callPriceMicros: 1_000,
      inputPriceMicros: 2_000_000,
      cachedInputPriceMicros: 500_000,
      outputPriceMicros: 10_000_000,
    });
  });
});

describe("costMicros", () => {
  it.each([
    ["nothing", {}, 0],
    ["1 call", { calls: 1 }, 1_000],
    ["1 million input tokens", { inputTokens: 1_000_000 }, 2_000_000],
    ["1 million cached input tokens", { cachedInputTokens: 1_000_000 }, 500_000],
    ["1 million output tokens", { outputTokens: 1_000_000 }, 10_000_000],
    ["1 million reasoning tokens", { reasoningTokens: 1_000_000 }, 10_000_000],
  ])("prices %s", (_name, usage, expected) => {
    expect(cost(usage)).toBe(expected);
  });

  it("prices the example from the design doc at $0.012", () => {
    // 1,000 for the call + 2,000 input + 1,000 cached + 5,000 output + 3,000 reasoning
    expect(
      cost({
        calls: 1,
        inputTokens: 1_000,
        cachedInputTokens: 2_000,
        outputTokens: 500,
        reasoningTokens: 300,
      }),
    ).toBe(12_000);
  });

  it("prices the example from the brief, a call with 2,500 output tokens", () => {
    expect(cost({ calls: 1, outputTokens: 2_500 })).toBe(26_000);
  });

  it("prices the whole Pro allowance at $20 at most, which is less than the $29 plan", () => {
    expect(cost({ calls: 10_000, outputTokens: 1_000_000 })).toBe(20_000_000);
  });
});

describe("rounding", () => {
  // One cached token costs half a micro-dollar.
  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 2],
  ])("rounds half a micro-dollar up: %i cached tokens cost %i", (cachedInputTokens, expected) => {
    expect(cost({ cachedInputTokens })).toBe(expected);
  });

  it("rounds anything below half down", () => {
    // Today's prices only ever leave a half, so this needs a price of its own.
    expect(cost({ inputTokens: 1 }, { ...PRICES, inputPriceMicros: 400_000 })).toBe(0);
  });

  it("happens once for the whole month, so the halves of two requests make a whole", () => {
    const request = { calls: 1, cachedInputTokens: 1 };

    expect(cost(request)).toBe(1_001);
    expect(cost({ calls: 2, cachedInputTokens: 2 })).toBe(2_001);
  });

  it("happens after the types are added up, and not for each type", () => {
    const prices = { ...PRICES, inputPriceMicros: 300_000, cachedInputPriceMicros: 300_000 };

    // 0.3 + 0.3 = 0.6. Rounded one by one, both would be 0.
    expect(cost({ inputTokens: 1, cachedInputTokens: 1 }, prices)).toBe(1);
  });
});

describe("totalCostMicros", () => {
  const request = {
    calls: 1,
    inputTokens: 1_000,
    cachedInputTokens: 2_000,
    outputTokens: 500,
    reasoningTokens: 300,
  };

  it("is 0 when nothing was used", () => {
    expect(totalCostMicros([])).toBe(0);
  });

  it("prices each part with its own prices", () => {
    const later = { ...PRICES, outputPriceMicros: 20_000_000 };

    // The same request costs 12,000 before the change, and 8,000 more after it.
    expect(
      totalCostMicros([
        { ...request, prices: PRICES },
        { ...request, prices: later },
      ]),
    ).toBe(32_000);
  });

  it("rounds once at the end, and not for each part", () => {
    const later = { ...PRICES, outputPriceMicros: 20_000_000 };
    const cachedToken = { ...NOTHING, cachedInputTokens: 1 };

    // Half a micro-dollar twice. Rounded one by one, they would cost 2.
    expect(
      totalCostMicros([
        { ...cachedToken, prices: PRICES },
        { ...cachedToken, prices: later },
      ]),
    ).toBe(1);
  });
});
