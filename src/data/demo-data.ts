import type { Pool, PoolClient } from "pg";
import { generateApiKey, hashApiKey } from "../logic/api-keys.js";
import { PLANS } from "../logic/plans.js";
import { inTransaction } from "./transaction.js";

// The IDs are fixed, so a second run finds the same customers and doesn't add them again.
const CUSTOMERS = [
  { id: "00000000-0000-4000-8000-000000000001", name: "Northwind Books", email: "billing@northwind-books.example" },
  {
    id: "00000000-0000-4000-8000-000000000002",
    name: "Blue Kettle Studio",
    email: "billing@blue-kettle-studio.example",
  },
];

export interface DemoCustomer {
  name: string;
  /** The real key. It is not saved, so this is the only chance to see it. */
  apiKey: string;
}

/** Adds the plans and two Free customers. Running it again only replaces their API keys. */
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
