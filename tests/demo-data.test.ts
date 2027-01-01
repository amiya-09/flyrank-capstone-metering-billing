import type { Pool } from "pg";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { addDemoData } from "../src/data/demo-data.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let database: TestDatabase;
let pool: Pool;

beforeEach(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterEach(() => database.drop());

/** 404 means the key was accepted, because this address doesn't exist. 401 means it was not. */
async function statusWith(apiKey: string): Promise<number> {
  const response = await request(buildApp(pool))
    .get("/nothing-here")
    .set("Authorization", `Bearer ${apiKey}`);
  return response.status;
}

async function subscriptions() {
  const { rows } = await pool.query(
    `SELECT name, plan_id, status FROM subscriptions JOIN tenants ON tenants.id = tenant_id
     ORDER BY name`,
  );
  return rows;
}

const THREE_FREE_CUSTOMERS = [
  { name: "Blue Kettle Studio", plan_id: "free", status: "active" },
  { name: "Copper Lane Bakery", plan_id: "free", status: "active" },
  { name: "Northwind Books", plan_id: "free", status: "active" },
];

describe("addDemoData", () => {
  it("adds both plans, with the limits and price from the design", async () => {
    await addDemoData(pool);

    const { rows } = await pool.query("SELECT * FROM plans ORDER BY id");
    expect(rows).toEqual([
      { id: "free", call_limit: 1_000, token_limit: 100_000, monthly_price_micros: 0 },
      { id: "pro", call_limit: 10_000, token_limit: 1_000_000, monthly_price_micros: 29_000_000 },
    ]);
  });

  it("adds three Free customers, each with a key that works", async () => {
    const customers = await addDemoData(pool);

    expect(customers.map((customer) => customer.name)).toEqual([
      "Northwind Books",
      "Blue Kettle Studio",
      "Copper Lane Bakery",
    ]);
    expect(await subscriptions()).toEqual(THREE_FREE_CUSTOMERS);
    expect(new Set(customers.map((customer) => customer.apiKey)).size).toBe(3);
    for (const { apiKey } of customers) {
      expect(await statusWith(apiKey)).toBe(404);
    }
  });

  it("gives each customer an email address, also when they were added before there were any", async () => {
    await addDemoData(pool);
    await pool.query("UPDATE tenants SET email = 'unknown-' || id || '@customer.example'");

    await addDemoData(pool);

    const { rows } = await pool.query("SELECT email FROM tenants ORDER BY email");
    expect(rows).toEqual([
      { email: "billing@blue-kettle-studio.example" },
      { email: "billing@copper-lane-bakery.example" },
      { email: "billing@northwind-books.example" },
    ]);
  });

  it("does not save the real keys anywhere", async () => {
    const [customer] = await addDemoData(pool);

    const { rows } = await pool.query("SELECT * FROM api_keys");
    expect(JSON.stringify(rows)).not.toContain(customer!.apiKey);
  });

  it("gives new keys and adds nobody twice when it runs again", async () => {
    const before = await addDemoData(pool);
    const after = await addDemoData(pool);

    expect(await subscriptions()).toEqual(THREE_FREE_CUSTOMERS);
    for (const { apiKey } of before) {
      expect(await statusWith(apiKey)).toBe(401);
    }
    for (const { apiKey } of after) {
      expect(await statusWith(apiKey)).toBe(404);
    }
  });

  it("leaves a customer who has upgraded on Pro", async () => {
    await addDemoData(pool);
    await pool.query(
      `UPDATE subscriptions SET plan_id = 'pro', stripe_subscription_id = 'sub_1',
         current_period_start = '2026-01-15', current_period_end = '2026-02-15'
       WHERE tenant_id = (SELECT id FROM tenants WHERE name = 'Northwind Books')`,
    );

    await addDemoData(pool);

    expect(await subscriptions()).toEqual([
      { name: "Blue Kettle Studio", plan_id: "free", status: "active" },
      { name: "Copper Lane Bakery", plan_id: "free", status: "active" },
      { name: "Northwind Books", plan_id: "pro", status: "active" },
    ]);
  });

  it("leaves one working key per customer when it runs several times at once", async () => {
    await Promise.all([1, 2, 3, 4].map(() => addDemoData(pool)));

    const { rows } = await pool.query(
      `SELECT count(*)::int AS keys FROM api_keys WHERE revoked_at IS NULL GROUP BY tenant_id`,
    );
    expect(rows).toEqual([{ keys: 1 }, { keys: 1 }, { keys: 1 }]);
  });
});
