import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

/** What the database itself refuses, even if my code has a bug. */

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  await insert("plans", { id: "free", call_limit: 1, token_limit: 1, monthly_price_micros: 0 });
  await insert("plans", { id: "pro", call_limit: 1, token_limit: 1, monthly_price_micros: 1 });
});

afterAll(() => database.drop());

async function insert(table: string, row: Record<string, unknown>): Promise<string> {
  const columns = Object.keys(row);
  const { rows } = await database.pool.query(
    `INSERT INTO ${table} (${columns.join(", ")})
     VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")}) RETURNING *`,
    Object.values(row),
  );
  return rows[0].id;
}

const addTenant = (row = {}) => insert("tenants", { name: "Test customer", email: "test@customer.example", ...row });

const period = (tenantId: string, row = {}) => ({
  tenant_id: tenantId,
  plan_id: "free",
  starts_at: "2026-01-01T00:00:00Z",
  ends_at: "2026-02-01T00:00:00Z",
  ...row,
});

const event = (tenantId: string, periodId: string, row = {}) => ({
  tenant_id: tenantId,
  period_id: periodId,
  idempotency_key: randomUUID(),
  request_hash: HASH,
  input_tokens: 0,
  cached_input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  call_price_micros: 1,
  input_price_micros: 1,
  cached_input_price_micros: 1,
  output_price_micros: 1,
  response: {},
  ...row,
});

const PRO = {
  plan_id: "pro",
  status: "active",
  stripe_subscription_id: "sub_1",
  current_period_start: "2026-01-15T00:00:00Z",
  current_period_end: "2026-02-15T00:00:00Z",
};

describe("usage_events", () => {
  it("refuses the same idempotency key twice for one tenant", async () => {
    const tenantId = await addTenant();
    const periodId = await insert("usage_periods", period(tenantId));
    await insert("usage_events", event(tenantId, periodId, { idempotency_key: "key-1" }));

    await expect(
      insert("usage_events", event(tenantId, periodId, { idempotency_key: "key-1" })),
    ).rejects.toMatchObject({ constraint: "usage_events_tenant_id_idempotency_key_key" });
  });

  it("lets two tenants use the same idempotency key", async () => {
    for (const tenantId of [await addTenant(), await addTenant()]) {
      const periodId = await insert("usage_periods", period(tenantId));
      await insert("usage_events", event(tenantId, periodId, { idempotency_key: "shared-key" }));
    }
  });

  it.each(["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens"])(
    "refuses a negative number of %s",
    async (column) => {
      const tenantId = await addTenant();
      const periodId = await insert("usage_periods", period(tenantId));

      await expect(
        insert("usage_events", event(tenantId, periodId, { [column]: -1 })),
      ).rejects.toMatchObject({ constraint: `usage_events_${column}_check` });
    },
  );

  it.each([
    "call_price_micros",
    "input_price_micros",
    "cached_input_price_micros",
    "output_price_micros",
  ])("refuses an event without %s, or with a negative one", async (column) => {
    const tenantId = await addTenant();
    const periodId = await insert("usage_periods", period(tenantId));
    const { [column]: _, ...withoutPrice }: Record<string, unknown> = event(tenantId, periodId);

    await expect(insert("usage_events", withoutPrice)).rejects.toMatchObject({
      code: "23502", // a missing value
      column,
    });
    await expect(
      insert("usage_events", event(tenantId, periodId, { [column]: -1 })),
    ).rejects.toMatchObject({ constraint: `usage_events_${column}_check` });
  });

  it("refuses an event in another tenant's period", async () => {
    const tenantId = await addTenant();
    const otherPeriodId = await insert("usage_periods", period(await addTenant()));

    await expect(
      insert("usage_events", event(tenantId, otherPeriodId)),
    ).rejects.toMatchObject({ constraint: "usage_events_period_of_same_tenant" });
  });
});

describe("usage_periods", () => {
  it("refuses a second open period, and allows it once the first is closed", async () => {
    const tenantId = await addTenant();
    const january = await insert("usage_periods", period(tenantId));
    const february = period(tenantId, {
      starts_at: "2026-02-01T00:00:00Z",
      ends_at: "2026-03-01T00:00:00Z",
    });

    await expect(insert("usage_periods", february)).rejects.toMatchObject({
      constraint: "usage_periods_one_open",
    });

    await database.pool.query("UPDATE usage_periods SET closed_at = ends_at WHERE id = $1", [january]);
    await insert("usage_periods", february);
  });

  it("refuses the same period twice, even after it was closed", async () => {
    const tenantId = await addTenant();
    await insert("usage_periods", period(tenantId, { closed_at: "2026-02-01T00:00:00Z" }));

    await expect(insert("usage_periods", period(tenantId))).rejects.toMatchObject({
      constraint: "usage_periods_tenant_id_plan_id_starts_at_key",
    });
  });
});

describe("subscriptions", () => {
  it("refuses Pro without a Stripe subscription", async () => {
    const tenantId = await addTenant();

    await expect(
      insert("subscriptions", { tenant_id: tenantId, plan_id: "pro", status: "active" }),
    ).rejects.toMatchObject({ constraint: "subscriptions_pro_comes_from_stripe" });
  });

  it("accepts Pro with one, and Free without one", async () => {
    await insert("subscriptions", { tenant_id: await addTenant(), ...PRO });
    await insert("subscriptions", { tenant_id: await addTenant(), plan_id: "free", status: "active" });
  });

  it("refuses a second subscription for one tenant", async () => {
    const tenantId = await addTenant();
    const free = { tenant_id: tenantId, plan_id: "free", status: "active" };
    await insert("subscriptions", free);

    await expect(insert("subscriptions", free)).rejects.toMatchObject({
      constraint: "subscriptions_pkey",
    });
  });
});

describe("api_keys", () => {
  it("refuses a real key where a hash belongs", async () => {
    const tenantId = await addTenant();

    await expect(
      insert("api_keys", { tenant_id: tenantId, key_hash: "mk_a-real-key" }),
    ).rejects.toMatchObject({ constraint: "api_keys_key_hash_check" });
  });

  it("refuses the same key for two tenants", async () => {
    await insert("api_keys", { tenant_id: await addTenant(), key_hash: OTHER_HASH });

    await expect(
      insert("api_keys", { tenant_id: await addTenant(), key_hash: OTHER_HASH }),
    ).rejects.toMatchObject({ constraint: "api_keys_key_hash_key" });
  });
});

describe("tenants", () => {
  it.each(["", "nobody", "two@at@signs.example", "a@b.example\nBcc: other@customer.example"])(
    "refuses %j as an email address",
    async (email) => {
      await expect(addTenant({ email })).rejects.toMatchObject({ constraint: "tenants_email_check" });
    },
  );
});

describe("usage_alerts", () => {
  const alert = (tenantId: string, periodId: string, row = {}) => ({
    tenant_id: tenantId,
    period_id: periodId,
    counted: "calls",
    threshold: 80,
    used: 800,
    usage_limit: 1_000,
    ...row,
  });

  it("refuses the same alert twice in one period, and allows the other three", async () => {
    const tenantId = await addTenant();
    const periodId = await insert("usage_periods", period(tenantId));
    await insert("usage_alerts", alert(tenantId, periodId));
    await insert("usage_alerts", alert(tenantId, periodId, { threshold: 100 }));
    await insert("usage_alerts", alert(tenantId, periodId, { counted: "tokens" }));
    await insert("usage_alerts", alert(tenantId, periodId, { counted: "tokens", threshold: 100 }));

    await expect(insert("usage_alerts", alert(tenantId, periodId))).rejects.toMatchObject({
      constraint: "usage_alerts_once_per_period",
    });
  });

  it("refuses an alert about another tenant's period", async () => {
    const otherPeriodId = await insert("usage_periods", period(await addTenant()));

    await expect(
      insert("usage_alerts", alert(await addTenant(), otherPeriodId)),
    ).rejects.toMatchObject({ constraint: "usage_alerts_period_of_same_tenant" });
  });
});

describe("Stripe", () => {
  it("refuses one Stripe customer for two tenants", async () => {
    await addTenant({ stripe_customer_id: "cus_1" });

    await expect(addTenant({ stripe_customer_id: "cus_1" })).rejects.toMatchObject({
      constraint: "tenants_stripe_customer_id_key",
    });
  });

  it("refuses the same Stripe event twice", async () => {
    const stripeEvent = {
      id: "evt_1",
      type: "customer.subscription.updated",
      stripe_customer_id: "cus_1",
    };
    await insert("stripe_events", stripeEvent);

    await expect(insert("stripe_events", stripeEvent)).rejects.toMatchObject({
      constraint: "stripe_events_pkey",
    });
  });
});
