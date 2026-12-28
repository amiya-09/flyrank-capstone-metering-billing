import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { calendarMonth } from "../src/logic/periods.js";
import {
  addCustomer,
  addUsage,
  openPeriod,
  upgradeToPro,
  type TestCustomer,
} from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const TOKENS = {
  inputTokens: 1_000,
  cachedInputTokens: 2_000,
  outputTokens: 500,
  reasoningTokens: 300,
};

let database: TestDatabase;
let pool: Pool;
let app: Express;
let customer: TestCustomer;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
  app = buildApp(pool);
});

afterAll(() => database.drop());

beforeEach(async () => {
  customer = await addCustomer(pool);
});

function getUsage(as = customer) {
  return request(app).get("/usage").set("Authorization", `Bearer ${as.apiKey}`);
}

function generate(key: string = randomUUID(), as = customer) {
  return request(app)
    .post("/generate")
    .set("Authorization", `Bearer ${as.apiKey}`)
    .set("Idempotency-Key", key)
    .send(TOKENS);
}

describe("GET /usage", () => {
  const month = calendarMonth(new Date());
  const lastMonth = calendarMonth(new Date(month.startsAt.getTime() - 1));

  it("shows the plan, the period, what is used and left, the cost and the earlier periods", async () => {
    const earlier = await openPeriod(pool, customer.tenantId, "free", lastMonth);
    await addUsage(pool, customer.tenantId, earlier, { calls: 2, ...TOKENS });
    await generate();
    await generate();
    await generate();

    const response = await getUsage();

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      plan: "free",
      status: "active",
      period: { startsAt: month.startsAt.toISOString(), endsAt: month.endsAt.toISOString() },
      apiCalls: { used: 3, limit: 1_000, remaining: 997 },
      tokens: { used: 11_400, limit: 100_000, remaining: 88_600 },
      costMicros: 36_000,
      earlierPeriods: [
        {
          plan: "free",
          period: {
            startsAt: lastMonth.startsAt.toISOString(),
            endsAt: lastMonth.endsAt.toISOString(),
          },
          apiCalls: { used: 2 },
          tokens: { used: 3_800 },
          // Two calls, and the tokens of one request
          costMicros: 13_000,
        },
      ],
    });
  });

  it("needs an API key", async () => {
    expect((await request(app).get("/usage")).status).toBe(401);
  });

  it("counts a retry once", async () => {
    await generate("order-1");
    await generate("order-1");

    expect((await getUsage()).body).toMatchObject({ apiCalls: { used: 1 }, costMicros: 12_000 });
  });

  it("doesn't count as a call itself", async () => {
    await getUsage();

    expect((await getUsage()).body.apiCalls.used).toBe(0);
  });

  it("shows a customer only their own usage, now and earlier", async () => {
    const other = await addCustomer(pool);
    const theirs = await openPeriod(pool, other.tenantId, "free", lastMonth);
    await addUsage(pool, other.tenantId, theirs, { calls: 5 });
    await generate(randomUUID(), other);

    const mine = await getUsage().query({ tenantId: other.tenantId });

    expect(mine.body).toMatchObject({ apiCalls: { used: 0 }, costMicros: 0, earlierPeriods: [] });
    expect((await getUsage(other)).body).toMatchObject({
      apiCalls: { used: 1 },
      costMicros: 12_000,
      earlierPeriods: [{ apiCalls: { used: 5 }, costMicros: 5_000 }],
    });
  });

  it("still answers when the limit is reached", async () => {
    const period = await openPeriod(pool, customer.tenantId, "free", month);
    await addUsage(pool, customer.tenantId, period, { calls: 1_000 });
    expect((await generate()).status).toBe(429);

    const response = await getUsage();

    expect(response.status).toBe(200);
    expect(response.body.apiCalls).toEqual({ used: 1_000, limit: 1_000, remaining: 0 });
  });

  it("still answers when a Pro payment has failed, and says so", async () => {
    await upgradeToPro(pool, customer.tenantId, month, "past_due");
    expect((await generate()).status).toBe(402);

    const response = await getUsage();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      plan: "pro",
      status: "past_due",
      apiCalls: { used: 0, limit: 10_000, remaining: 10_000 },
    });
  });
});
