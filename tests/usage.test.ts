import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresUsage } from "../src/data/postgres-usage.js";
import { calendarMonth } from "../src/logic/periods.js";
import { hashRequest, recordUsage } from "../src/logic/usage.js";
import { addCustomer } from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const TOKENS = { inputTokens: 1, cachedInputTokens: 2, outputTokens: 3, reasoningTokens: 4 };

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

/** Records one request as if it was sent at the given time. */
function recordAt(time: string, idempotencyKey: string = randomUUID()) {
  return recordUsage(
    new PostgresUsage(pool),
    { tenantId, idempotencyKey, tokens: TOKENS },
    new Date(time),
  );
}

async function periods() {
  const { rows } = await pool.query(
    `SELECT plan_id, starts_at, ends_at, closed_at,
       (SELECT count(*)::int FROM usage_events WHERE period_id = usage_periods.id) AS events
     FROM usage_periods WHERE tenant_id = $1 ORDER BY starts_at`,
    [tenantId],
  );
  return rows;
}

const date = (time: string) => new Date(time);

describe("calendarMonth", () => {
  it.each([
    ["2026-01-15T10:30:00Z", "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"],
    ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"],
    ["2026-01-31T23:59:59.999Z", "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"],
    ["2026-12-31T23:59:59.999Z", "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z"],
    ["2028-02-29T12:00:00Z", "2028-02-01T00:00:00Z", "2028-03-01T00:00:00Z"],
    // Already 1 February in India, but still January in UTC.
    ["2026-02-01T03:00:00+05:30", "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"],
  ])("puts %s in the right month", (now, startsAt, endsAt) => {
    expect(calendarMonth(date(now))).toEqual({ startsAt: date(startsAt), endsAt: date(endsAt) });
  });
});

describe("the usage period of a Free customer", () => {
  it("opens on the first request of the month, and is shared by the rest", async () => {
    expect(await periods()).toEqual([]);

    await recordAt("2026-01-10T00:00:00Z");
    await recordAt("2026-01-31T23:59:59.999Z");

    expect(await periods()).toEqual([
      {
        plan_id: "free",
        starts_at: date("2026-01-01T00:00:00Z"),
        ends_at: date("2026-02-01T00:00:00Z"),
        closed_at: null,
        events: 2,
      },
    ]);
  });

  it("closes at midnight UTC on the 1st, and a new one opens", async () => {
    await recordAt("2026-01-31T23:59:59.999Z");
    await recordAt("2026-02-01T00:00:00.000Z");

    expect(await periods()).toEqual([
      expect.objectContaining({ closed_at: date("2026-02-01T00:00:00Z"), events: 1 }),
      {
        plan_id: "free",
        starts_at: date("2026-02-01T00:00:00Z"),
        ends_at: date("2026-03-01T00:00:00Z"),
        closed_at: null,
        events: 1,
      },
    ]);
  });

  it("skips the months without any requests", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    await recordAt("2026-04-10T00:00:00Z");

    expect((await periods()).map((period) => period.starts_at)).toEqual([
      date("2026-01-01T00:00:00Z"),
      date("2026-04-01T00:00:00Z"),
    ]);
  });

  it("opens only once when the first requests of a month arrive together", async () => {
    await recordAt("2026-01-10T00:00:00Z");
    await Promise.all(Array.from({ length: 20 }, () => recordAt("2026-02-01T00:00:00Z")));

    expect((await periods()).map((period) => period.events)).toEqual([1, 20]);
  });
});

describe("a retry after the month has ended", () => {
  it("gets the January answer, and February stays empty", async () => {
    const first = await recordAt("2026-01-31T23:59:59Z", "order-1");
    const retry = await recordAt("2026-02-01T00:00:05Z", "order-1");

    expect(retry).toEqual({ answer: first.answer, replayed: true });
    expect((await periods()).map((period) => period.events)).toEqual([1]);
  });
});

describe("the usage period of a Pro customer", () => {
  it("stays open after its end date, until Stripe confirms the renewal", async () => {
    await pool.query(
      `INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at)
       VALUES ($1, 'pro', '2026-01-20T00:00:00Z', '2026-02-20T00:00:00Z')`,
      [tenantId],
    );

    await recordAt("2026-02-21T00:00:00Z");

    expect(await periods()).toEqual([
      expect.objectContaining({ plan_id: "pro", closed_at: null, events: 1 }),
    ]);
  });
});

describe("hashRequest", () => {
  it("never changes, so a retry of a request saved before an update still matches", () => {
    // From: printf '{"inputTokens":1,"cachedInputTokens":2,"outputTokens":3,"reasoningTokens":4}' | sha256sum
    expect(hashRequest(TOKENS)).toBe(
      "e2a9dfd1b04bae29da4a3c93cb248c6deef2a32017e573d83c8493c54f5cf966",
    );
  });
});
