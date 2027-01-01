import type { Pool, PoolClient } from "pg";
import { generateApiKey, hashApiKey } from "../logic/api-keys.js";
import { PLANS } from "../logic/plans.js";
import { PRICES } from "../logic/prices.js";
import { reportUsage, type UsageReport } from "../logic/usage-report.js";
import { recordUsage, type UsageStore } from "../logic/usage.js";
import { PostgresUsage } from "./postgres-usage.js";
import { inTransaction } from "./transaction.js";

/** This one is almost at the Free limit, so the limit can be shown without sending 1,000 calls. */
const ALMOST_AT_LIMIT = {
  id: "00000000-0000-4000-8000-000000000003",
  name: "Copper Lane Bakery",
  email: "billing@copper-lane-bakery.example",
};
const CALLS_ALMOST_AT_LIMIT = 998;
/** 60 tokens that cost 1,250 micro-dollars with the call, so the total is easy to check by hand. */
const SMALL_REQUEST = { inputTokens: 20, cachedInputTokens: 20, outputTokens: 15, reasoningTokens: 5 };

// The IDs are fixed, so a second run finds the same customers and doesn't add them again.
const CUSTOMERS = [
  { id: "00000000-0000-4000-8000-000000000001", name: "Northwind Books", email: "billing@northwind-books.example" },
  {
    id: "00000000-0000-4000-8000-000000000002",
    name: "Blue Kettle Studio",
    email: "billing@blue-kettle-studio.example",
  },
  ALMOST_AT_LIMIT,
];

export interface DemoCustomer {
  name: string;
  /** The real key. It is not saved, so this is the only chance to see it. */
  apiKey: string;
}

/** Adds the plans and three Free customers. Running it again only replaces their API keys. */
export function addDemoData(pool: Pool): Promise<DemoCustomer[]> {
  return inTransaction(pool, async (client) => {
    // Saving the plans also locks them, so a second run at the same moment waits here.
    await savePlans(client);

    const customers: DemoCustomer[] = [];
    for (const { id, name, email } of CUSTOMERS) {
      await addFreeCustomer(client, id, name, email);
      customers.push({ name, apiKey: await replaceApiKeys(client, id) });
    }
    return customers;
  });
}

/**
 * Brings one demo customer to 998 calls in the current period. The calls are recorded in the same
 * way as real ones, so their tokens, cost and alert are right too. It never goes past 998, and a
 * customer who has upgraded is left alone.
 */
export async function fillAlmostToLimit(pool: Pool, now: Date): Promise<UsageReport> {
  const store = new PostgresUsage(pool);
  const tenantId = ALMOST_AT_LIMIT.id;

  // All in one transaction, because 998 separate ones are slow. A second run waits for the lock.
  await store.withLockedTenant(tenantId, async (usage) => {
    const alreadyLocked: UsageStore = { withLockedTenant: (_tenantId, work) => work(usage) };
    const { plan, period, apiCalls } = await reportUsage(alreadyLocked, tenantId, now);
    if (plan !== "free") {
      return;
    }
    for (let call = apiCalls.used + 1; call <= CALLS_ALMOST_AT_LIMIT; call++) {
      const idempotencyKey = `demo-${period.startsAt.toISOString()}-${call}`;
      const request = { tenantId, idempotencyKey, tokens: SMALL_REQUEST };
      await recordUsage(alreadyLocked, request, now, PRICES);
    }
  });
  return reportUsage(store, tenantId, now);
}

async function savePlans(client: PoolClient): Promise<void> {
  for (const plan of PLANS) {
    await client.query(
      `INSERT INTO plans (id, call_limit, token_limit, monthly_price_micros)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         call_limit = excluded.call_limit,
         token_limit = excluded.token_limit,
         monthly_price_micros = excluded.monthly_price_micros`,
      [plan.id, plan.callLimit, plan.tokenLimit, plan.monthlyPriceMicros],
    );
  }
}

async function addFreeCustomer(
  client: PoolClient,
  id: string,
  name: string,
  email: string,
): Promise<void> {
  await client.query(
    `INSERT INTO tenants (id, name, email) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET email = excluded.email`,
    [id, name, email],
  );
  // DO NOTHING matters here: a customer who has upgraded through Stripe stays on Pro.
  await client.query(
    `INSERT INTO subscriptions (tenant_id, plan_id, status) VALUES ($1, 'free', 'active')
     ON CONFLICT (tenant_id) DO NOTHING`,
    [id],
  );
}

async function replaceApiKeys(client: PoolClient, tenantId: string): Promise<string> {
  await client.query(
    "UPDATE api_keys SET revoked_at = now() WHERE tenant_id = $1 AND revoked_at IS NULL",
    [tenantId],
  );
  const apiKey = generateApiKey();
  await client.query("INSERT INTO api_keys (tenant_id, key_hash) VALUES ($1, $2)", [
    tenantId,
    hashApiKey(apiKey),
  ]);
  return apiKey;
}
