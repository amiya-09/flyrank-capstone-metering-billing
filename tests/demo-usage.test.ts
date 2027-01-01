import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addDemoData, fillAlmostToLimit } from "../src/data/demo-data.js";
import { PostgresUsage } from "../src/data/postgres-usage.js";
import { QuotaExceededError } from "../src/logic/errors.js";
import { calendarMonth } from "../src/logic/periods.js";
import { PRICES } from "../src/logic/prices.js";
import { recordUsage } from "../src/logic/usage.js";
import { addUsage, openPeriod, upgradeToPro } from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const BAKERY = "00000000-0000-4000-8000-000000000003";
const JANUARY = new Date("2027-01-20T12:00:00Z");
const FEBRUARY = new Date("2027-02-03T12:00:00Z");

let database: TestDatabase;
let pool: Pool;

beforeEach(async () => {
  database = await createTestDatabase();
  pool = database.pool;
  await addDemoData(pool);
});

afterEach(() => database.drop());

/** Saves calls directly, so a test doesn't have to wait until all 998 are recorded. */
async function addEarlierCalls(calls: number, period = calendarMonth(JANUARY)): Promise<void> {
  await addUsage(pool, BAKERY, await openPeriod(pool, BAKERY, "free", period), { calls });
}

function call(key: string) {
  const tokens = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  const request = { tenantId: BAKERY, idempotencyKey: key, tokens };
  return recordUsage(new PostgresUsage(pool), request, JANUARY, PRICES);
}

describe("fillAlmostToLimit", () => {
  it("leaves room for exactly two more calls, and a second run adds nothing", async () => {
    await fillAlmostToLimit(pool, JANUARY);
    expect((await fillAlmostToLimit(pool, JANUARY)).apiCalls.used).toBe(998);

    await call("call-999");
    await call("call-1000");
    await expect(call("call-1001")).rejects.toBeInstanceOf(QuotaExceededError);
    expect((await fillAlmostToLimit(pool, JANUARY)).apiCalls.used).toBe(1_000);
  });

  it("adds real usage for this customer only, with a cost that can be checked by hand", async () => {
    // Each call costs 1,000 + 20 x 2 + 20 x 0.5 + 20 x 10 = 1,250 micro-dollars.
    expect(await fillAlmostToLimit(pool, JANUARY)).toMatchObject({
      plan: "free",
      apiCalls: { used: 998, limit: 1_000, remaining: 2 },
      tokens: { used: 998 * 60 },
      costMicros: 998 * 1_250,
    });

    const events = await pool.query("SELECT DISTINCT tenant_id FROM usage_events");
    expect(events.rows).toEqual([{ tenant_id: BAKERY }]);
    const alerts = await pool.query("SELECT counted, threshold FROM usage_alerts");
    expect(alerts.rows).toEqual([{ counted: "calls", threshold: 80 }]);
  });

  it("only adds the calls that are missing", async () => {
    await addEarlierCalls(990);

    expect((await fillAlmostToLimit(pool, JANUARY)).apiCalls.used).toBe(998);
  });

  it("stops at 998 when it runs several times at once", async () => {
    await addEarlierCalls(950);

    const filled = await Promise.all([1, 2, 3].map(() => fillAlmostToLimit(pool, JANUARY)));
    expect(filled.map(({ apiCalls }) => apiCalls.used)).toEqual([998, 998, 998]);
  });

  it("fills a new month again", async () => {
    await addEarlierCalls(998);

    const filled = await fillAlmostToLimit(pool, FEBRUARY);
    expect(filled.apiCalls.used).toBe(998);
    expect(filled.earlierPeriods.map(({ apiCalls }) => apiCalls.used)).toEqual([998]);
  });

  it("also fills the new Free period after Pro was cancelled in the same month", async () => {
    await addEarlierCalls(990);
    await fillAlmostToLimit(pool, JANUARY);
    await pool.query("UPDATE usage_periods SET closed_at = $1", [JANUARY]);
    await addEarlierCalls(990, { startsAt: JANUARY, endsAt: calendarMonth(JANUARY).endsAt });

    expect((await fillAlmostToLimit(pool, JANUARY)).apiCalls.used).toBe(998);
  });

  it("leaves a customer who has upgraded alone", async () => {
    await upgradeToPro(pool, BAKERY, { startsAt: JANUARY, endsAt: FEBRUARY });

    const filled = await fillAlmostToLimit(pool, JANUARY);
    expect(filled).toMatchObject({ plan: "pro", apiCalls: { used: 0 } });
  });
});
