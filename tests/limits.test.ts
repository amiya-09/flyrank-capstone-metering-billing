import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresUsage } from "../src/data/postgres-usage.js";
import { PRICES } from "../src/logic/prices.js";
import { recordUsage, type TokenCounts } from "../src/logic/usage.js";
import { addCustomer, addUsage, openPeriod, upgradeToPro } from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const JANUARY = {
  startsAt: new Date("2026-01-01T00:00:00Z"),
  endsAt: new Date("2026-02-01T00:00:00Z"),
};
const PRO_PERIOD = {
  startsAt: new Date("2026-01-20T09:30:00Z"),
  endsAt: new Date("2026-02-20T09:30:00Z"),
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

interface Options {
  tokens?: Partial<TokenCounts>;
  at?: string;
  key?: string;
}

function record({ tokens = {}, at = "2026-01-25T12:00:00Z", key = randomUUID() }: Options = {}) {
  return recordUsage(
    new PostgresUsage(pool),
    { tenantId, idempotencyKey: key, tokens: { ...NO_TOKENS, ...tokens } },
    new Date(at),
    PRICES,
  );
}

async function eventCount(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM usage_events WHERE tenant_id = $1",
    [tenantId],
  );
  return rows[0]!.count;
}

const ALLOWED = { replayed: false };
const refused = (reached: object) => ({ name: "QuotaExceededError", reached });

describe("the call limit", () => {
  describe.each([
    { plan: "free", limit: 1_000 },
    { plan: "pro", limit: 10_000 },
  ] as const)("on $plan", ({ plan, limit }) => {
    async function useCalls(calls: number) {
      const period =
        plan === "pro"
          ? await upgradeToPro(pool, tenantId, PRO_PERIOD)
          : await openPeriod(pool, tenantId, "free", JANUARY);
      await addUsage(pool, tenantId, period, { calls });
    }

    it("allows a call just under the limit", async () => {
      await useCalls(limit - 2);

      await expect(record()).resolves.toMatchObject(ALLOWED);
      expect(await eventCount()).toBe(limit - 1);
    });

    it("allows the call that lands exactly on the limit, and refuses the next one", async () => {
      await useCalls(limit - 1);

      await expect(record()).resolves.toMatchObject(ALLOWED);
      await expect(record()).rejects.toMatchObject(
        refused({ counted: "calls", used: limit, requested: 1, limit }),
      );
      expect(await eventCount()).toBe(limit);
    });
  });
});

describe("the token limit", () => {
  let period: string;

  beforeEach(async () => {
    period = await openPeriod(pool, tenantId, "free", JANUARY);
  });

  it.each([
    ["just under", 1_999],
    ["exactly at", 2_000],
  ])("allows a request that ends %s the limit", async (_case, inputTokens) => {
    await addUsage(pool, tenantId, period, { inputTokens: 98_000 });

    await expect(record({ tokens: { inputTokens } })).resolves.toMatchObject(ALLOWED);
  });

  it("refuses a request that ends one token over", async () => {
    await addUsage(pool, tenantId, period, { inputTokens: 98_000 });

    await expect(record({ tokens: { inputTokens: 2_001 } })).rejects.toMatchObject(
      refused({ counted: "tokens", used: 98_000, requested: 2_001, limit: 100_000 }),
    );
    expect(await eventCount()).toBe(1);
  });

  it("refuses a request as a whole, and still allows a smaller one", async () => {
    await addUsage(pool, tenantId, period, { inputTokens: 98_000 });

    await expect(record({ tokens: { inputTokens: 3_800 } })).rejects.toMatchObject(refused({}));
    await expect(record({ tokens: { inputTokens: 2_000 } })).resolves.toMatchObject(ALLOWED);
  });

  it("still allows a request without tokens when all tokens are used", async () => {
    await addUsage(pool, tenantId, period, { inputTokens: 100_000 });

    await expect(record()).resolves.toMatchObject(ALLOWED);
  });

  it.each(["inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens"] as const)(
    "counts %s, both in the request and in earlier usage",
    async (kind) => {
      await addUsage(pool, tenantId, period, { [kind]: 99_999 });

      await expect(record({ tokens: { [kind]: 2 } })).rejects.toMatchObject(
        refused({ used: 99_999, requested: 2 }),
      );
    },
  );

  it("can add up counts that are too large for an integer column together", async () => {
    // Only possible for usage that was saved before there was a limit.
    const huge = 1_000_000_000;
    await addUsage(pool, tenantId, period, {
      inputTokens: huge,
      cachedInputTokens: huge,
      outputTokens: huge,
      reasoningTokens: huge,
    });

    await expect(record({ tokens: { inputTokens: 1 } })).rejects.toMatchObject(
      refused({ used: 4 * huge }),
    );
  });
});

describe("what counts towards the limit", () => {
  it("is only the usage of this customer", async () => {
    const other = (await addCustomer(pool)).tenantId;
    const theirs = await openPeriod(pool, other, "free", JANUARY);
    await addUsage(pool, other, theirs, { calls: 1_000 });

    await expect(record()).resolves.toMatchObject(ALLOWED);
  });

  it("is only the usage of this month, so a blocked customer can go on at midnight UTC", async () => {
    const period = await openPeriod(pool, tenantId, "free", JANUARY);
    await addUsage(pool, tenantId, period, { calls: 1_000 });

    await expect(record({ at: "2026-01-31T23:59:59.999Z" })).rejects.toMatchObject(refused({}));
    await expect(record({ at: "2026-02-01T00:00:00Z" })).resolves.toMatchObject(ALLOWED);
  });

  it("starts at 0 after an upgrade, and the refused request can be sent again", async () => {
    const period = await openPeriod(pool, tenantId, "free", JANUARY);
    await addUsage(pool, tenantId, period, { calls: 1_000 });
    await expect(record({ key: "order-1" })).rejects.toMatchObject(refused({}));

    await upgradeToPro(pool, tenantId, PRO_PERIOD);

    await expect(record({ key: "order-1" })).resolves.toMatchObject(ALLOWED);
  });
});

describe("a refused request", () => {
  it("saves nothing, not even a new usage period", async () => {
    await expect(record({ tokens: { inputTokens: 100_001 } })).rejects.toMatchObject(refused({}));

    const { rows } = await pool.query("SELECT id FROM usage_periods WHERE tenant_id = $1", [
      tenantId,
    ]);
    expect(rows).toEqual([]);
    expect(await eventCount()).toBe(0);
  });

  it("is told when the allowance starts again", async () => {
    const period = await openPeriod(pool, tenantId, "free", JANUARY);
    await addUsage(pool, tenantId, period, { calls: 1_000 });

    // Half a second is rounded up, so nobody is told to come back too early.
    await expect(record({ at: "2026-01-31T23:59:00.500Z" })).rejects.toMatchObject({
      reset: { at: JANUARY.endsAt, inSeconds: 60 },
    });
  });

  it("gets no date when the Pro renewal is late, because only Stripe can confirm it", async () => {
    const period = await upgradeToPro(pool, tenantId, PRO_PERIOD);
    await addUsage(pool, tenantId, period, { calls: 10_000 });

    const error = await record({ at: "2026-02-20T09:30:00Z" }).catch((thrown) => thrown);

    expect(error).toMatchObject(refused({ counted: "calls" }));
    expect(error.reset).toBeUndefined();
  });

  it("gets no date when it is larger than the whole allowance, even if the calls are used up too", async () => {
    const period = await openPeriod(pool, tenantId, "free", JANUARY);
    await addUsage(pool, tenantId, period, { calls: 1_000 });

    const error = await record({ tokens: { inputTokens: 100_001 } }).catch((thrown) => thrown);

    expect(error).toMatchObject(refused({ counted: "tokens", requested: 100_001 }));
    expect(error.reset).toBeUndefined();
  });
});

describe("a failed payment", () => {
  it.each(["past_due", "unpaid"] as const)("blocks a customer who is %s", async (status) => {
    await upgradeToPro(pool, tenantId, PRO_PERIOD, status);

    await expect(record()).rejects.toMatchObject({ name: "PaymentFailedError" });
    expect(await eventCount()).toBe(0);
  });

  it("is reported before the limit, because waiting for the reset would not help", async () => {
    const period = await upgradeToPro(pool, tenantId, PRO_PERIOD, "past_due");
    await addUsage(pool, tenantId, period, { calls: 10_000 });

    await expect(record()).rejects.toMatchObject({ name: "PaymentFailedError" });
  });

  it("no longer blocks once the payment goes through, and the same key still works", async () => {
    await upgradeToPro(pool, tenantId, PRO_PERIOD, "past_due");
    await expect(record({ key: "order-1" })).rejects.toMatchObject({ name: "PaymentFailedError" });

    await pool.query("UPDATE subscriptions SET status = 'active' WHERE tenant_id = $1", [tenantId]);

    await expect(record({ key: "order-1" })).resolves.toMatchObject(ALLOWED);
  });

  it("does not stop a retry of a request that was already recorded", async () => {
    await upgradeToPro(pool, tenantId, PRO_PERIOD);
    await record({ key: "order-1" });
    await pool.query("UPDATE subscriptions SET status = 'past_due' WHERE tenant_id = $1", [
      tenantId,
    ]);

    await expect(record({ key: "order-1" })).resolves.toMatchObject({ replayed: true });
  });
});
