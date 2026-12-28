import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresUsage } from "../src/data/postgres-usage.js";
import { PRICES } from "../src/logic/prices.js";
import { reportUsage } from "../src/logic/usage-report.js";
import { recordUsage } from "../src/logic/usage.js";
import { addCustomer, addUsage, openPeriod, upgradeToPro } from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

/** The example from the design doc. It costs 12,000 micro-dollars and uses 3,800 tokens. */
const TOKENS = {
  inputTokens: 1_000,
  cachedInputTokens: 2_000,
  outputTokens: 500,
  reasoningTokens: 300,
};
const NO_TOKENS = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };

let database: TestDatabase;
let pool: Pool;
let tenantId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterAll(() => database.drop());

beforeEach(async () => {
  tenantId = (await addCustomer(pool)).tenantId;
});

const date = (time: string) => new Date(time);

/** Records one request as if it was sent at the given time. */
function recordAt(time: string, { tokens = TOKENS, prices = PRICES } = {}) {
  return recordUsage(
    new PostgresUsage(pool),
    { tenantId, idempotencyKey: randomUUID(), tokens },
    date(time),
    prices,
  );
}

const reportAt = (time: string) => reportUsage(new PostgresUsage(pool), tenantId, date(time));

async function closePeriodAt(periodId: string, time: string) {
  await pool.query("UPDATE usage_periods SET closed_at = $2 WHERE id = $1", [periodId, time]);
}

describe("the current period", () => {
  it("is empty for a customer who has never sent anything", async () => {
    expect(await reportAt("2026-01-10T00:00:00Z")).toEqual({
      plan: "free",
      status: "active",
      period: { startsAt: date("2026-01-01T00:00:00Z"), endsAt: date("2026-02-01T00:00:00Z") },
      apiCalls: { used: 0, limit: 1_000, remaining: 1_000 },
      tokens: { used: 0, limit: 100_000, remaining: 100_000 },
      costMicros: 0,
      earlierPeriods: [],
    });
  });

  it("adds up the calls, the tokens and the cost", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    await recordAt("2026-01-11T00:00:00Z");
    await recordAt("2026-01-12T00:00:00Z");

    expect(await reportAt("2026-01-13T00:00:00Z")).toMatchObject({
      apiCalls: { used: 3, limit: 1_000, remaining: 997 },
      tokens: { used: 11_400, limit: 100_000, remaining: 88_600 },
      costMicros: 36_000,
    });
  });

  it("prices each request at the prices it was recorded at", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    await recordAt("2026-01-20T00:00:00Z", {
      prices: { ...PRICES, outputPriceMicros: 20_000_000 },
    });

    // 12,000 before the change and 20,000 after it
    expect(await reportAt("2026-01-21T00:00:00Z")).toMatchObject({
      apiCalls: { used: 2 },
      tokens: { used: 7_600 },
      costMicros: 32_000,
    });
  });

  it.each([
    "callPriceMicros",
    "inputPriceMicros",
    "cachedInputPriceMicros",
    "outputPriceMicros",
  ] as const)("notices a change of only %s", async (price) => {
    await recordAt("2026-01-10T00:00:00Z");
    await recordAt("2026-01-20T00:00:00Z", { prices: { ...PRICES, [price]: 0 } });

    // What is left of the second request when one of its prices is 0
    const second = {
      callPriceMicros: 11_000,
      inputPriceMicros: 10_000,
      cachedInputPriceMicros: 11_000,
      outputPriceMicros: 4_000,
    }[price];
    expect((await reportAt("2026-01-21T00:00:00Z")).costMicros).toBe(12_000 + second);
  });

  it("rounds the total once, so it can be less than the single costs together", async () => {
    const tokens = { ...NO_TOKENS, cachedInputTokens: 1 };
    const first = await recordAt("2026-01-10T00:00:00Z", { tokens });
    const second = await recordAt("2026-01-10T00:00:00Z", { tokens });

    expect(first.answer.costMicros + second.answer.costMicros).toBe(2_002);
    expect((await reportAt("2026-01-11T00:00:00Z")).costMicros).toBe(2_001);
  });

  it("never shows less than 0 remaining", async () => {
    const period = await openPeriod(pool, tenantId, "free", {
      startsAt: date("2026-01-01T00:00:00Z"),
      endsAt: date("2026-02-01T00:00:00Z"),
    });
    // Possible if I ever lower the limits of a plan.
    await addUsage(pool, tenantId, period, { calls: 1_001, outputTokens: 100_001 });

    expect(await reportAt("2026-01-10T00:00:00Z")).toMatchObject({
      apiCalls: { used: 1_001, limit: 1_000, remaining: 0 },
      tokens: { used: 100_001, limit: 100_000, remaining: 0 },
    });
  });
});

describe("when a new month starts", () => {
  it("starts again at 0, and moves the old month to the earlier periods", async () => {
    await recordAt("2026-01-31T23:59:59.999Z");

    expect(await reportAt("2026-01-31T23:59:59.999Z")).toMatchObject({
      apiCalls: { used: 1 },
      earlierPeriods: [],
    });
    expect(await reportAt("2026-02-01T00:00:00Z")).toEqual({
      plan: "free",
      status: "active",
      period: { startsAt: date("2026-02-01T00:00:00Z"), endsAt: date("2026-03-01T00:00:00Z") },
      apiCalls: { used: 0, limit: 1_000, remaining: 1_000 },
      tokens: { used: 0, limit: 100_000, remaining: 100_000 },
      costMicros: 0,
      earlierPeriods: [
        {
          plan: "free",
          period: { startsAt: date("2026-01-01T00:00:00Z"), endsAt: date("2026-02-01T00:00:00Z") },
          apiCalls: { used: 1 },
          tokens: { used: 3_800 },
          costMicros: 12_000,
        },
      ],
    });
  });

  it("opens the new period only once when many checks arrive together", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    const checkTogether = (time: string) =>
      Promise.all(Array.from({ length: 20 }, () => reportAt(time)));
    // Opens all the database connections first. Otherwise the first check would be done before
    // the others have even connected, and a missing lock would go unnoticed.
    await checkTogether("2026-01-11T00:00:00Z");

    await checkTogether("2026-02-01T00:00:00Z");

    const { rows } = await pool.query("SELECT 1 FROM usage_periods WHERE tenant_id = $1", [
      tenantId,
    ]);
    expect(rows).toHaveLength(2);
  });
});

describe("the earlier periods", () => {
  it("keep their cost after a price change", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    await recordAt("2026-02-10T00:00:00Z", {
      prices: { ...PRICES, outputPriceMicros: 20_000_000 },
    });

    const report = await reportAt("2026-02-11T00:00:00Z");

    expect(report.costMicros).toBe(20_000);
    expect(report.earlierPeriods.map((period) => period.costMicros)).toEqual([12_000]);
  });

  it("leave out the months in which nothing was used", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    // Looking opens a period for February, but nothing is used in it.
    await reportAt("2026-02-10T00:00:00Z");

    const { earlierPeriods } = await reportAt("2026-03-10T00:00:00Z");

    expect(earlierPeriods.map(({ period }) => period.startsAt)).toEqual([
      date("2026-01-01T00:00:00Z"),
    ]);
  });

  it("are the last 12, with the newest first", async () => {
    // 14 months, from January 2025 to February 2026. Each has one call more than the one before.
    for (let month = 0; month < 14; month++) {
      const endsAt = new Date(Date.UTC(2025, month + 1, 1));
      const period = await openPeriod(pool, tenantId, "free", {
        startsAt: new Date(Date.UTC(2025, month, 1)),
        endsAt,
      });
      await addUsage(pool, tenantId, period, { calls: month + 1 });
      await closePeriodAt(period, endsAt.toISOString());
    }

    const { earlierPeriods } = await reportAt("2026-03-10T00:00:00Z");

    expect(earlierPeriods.map(({ apiCalls }) => apiCalls.used)).toEqual([
      14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
    ]);
  });
});

describe("a customer who upgrades to Pro", () => {
  it("sees the Pro limits from 0, and the Free usage up to the moment of the upgrade", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    const { rows } = await pool.query("SELECT id FROM usage_periods WHERE tenant_id = $1", [
      tenantId,
    ]);
    await upgradeToPro(pool, tenantId, {
      startsAt: date("2026-01-20T09:30:00Z"),
      endsAt: date("2026-02-20T09:30:00Z"),
    });
    await closePeriodAt(rows[0].id, "2026-01-20T09:30:00Z");
    await recordAt("2026-01-21T00:00:00Z");

    expect(await reportAt("2026-01-22T00:00:00Z")).toEqual({
      plan: "pro",
      status: "active",
      period: { startsAt: date("2026-01-20T09:30:00Z"), endsAt: date("2026-02-20T09:30:00Z") },
      apiCalls: { used: 1, limit: 10_000, remaining: 9_999 },
      tokens: { used: 3_800, limit: 1_000_000, remaining: 996_200 },
      costMicros: 12_000,
      earlierPeriods: [
        {
          plan: "free",
          period: { startsAt: date("2026-01-01T00:00:00Z"), endsAt: date("2026-01-20T09:30:00Z") },
          apiCalls: { used: 1 },
          tokens: { used: 3_800 },
          costMicros: 12_000,
        },
      ],
    });
  });

  it("stays in the old Pro period while the renewal is late", async () => {
    await upgradeToPro(pool, tenantId, {
      startsAt: date("2026-01-20T09:30:00Z"),
      endsAt: date("2026-02-20T09:30:00Z"),
    });
    await recordAt("2026-02-20T10:00:00Z");

    expect(await reportAt("2026-02-21T00:00:00Z")).toMatchObject({
      plan: "pro",
      period: { startsAt: date("2026-01-20T09:30:00Z"), endsAt: date("2026-02-20T09:30:00Z") },
      apiCalls: { used: 1 },
      earlierPeriods: [],
    });
  });
});

describe("the data layer", () => {
  it("adds up nothing for a period of another customer", async () => {
    const other = await addCustomer(pool);
    const theirs = await openPeriod(pool, other.tenantId, "free", {
      startsAt: date("2026-01-01T00:00:00Z"),
      endsAt: date("2026-02-01T00:00:00Z"),
    });
    await addUsage(pool, other.tenantId, theirs, { calls: 5 });

    const parts = await new PostgresUsage(pool).withLockedTenant(tenantId, (usage) =>
      usage.pricedUsageIn([theirs]),
    );

    expect(parts.size).toBe(0);
  });
});
