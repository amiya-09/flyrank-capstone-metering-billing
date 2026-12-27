import type { Pool } from "pg";
import { generateApiKey, hashApiKey } from "../src/logic/api-keys.js";
import { PLANS } from "../src/logic/plans.js";

export interface TestCustomer {
  tenantId: string;
  apiKey: string;
}

/** Adds a customer on the Free plan, with a working API key. */
export async function addCustomer(pool: Pool): Promise<TestCustomer> {
  for (const plan of PLANS) {
    await pool.query("INSERT INTO plans VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
      plan.id,
      plan.callLimit,
      plan.tokenLimit,
      plan.monthlyPriceMicros,
    ]);
  }
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO tenants (name) VALUES ('Test customer') RETURNING id",
  );
  const tenantId = rows[0]!.id;
  const apiKey = generateApiKey();
  await pool.query("INSERT INTO api_keys (tenant_id, key_hash) VALUES ($1, $2)", [
    tenantId,
    hashApiKey(apiKey),
  ]);
  await pool.query(
    "INSERT INTO subscriptions (tenant_id, plan_id, status) VALUES ($1, 'free', 'active')",
    [tenantId],
  );
  return { tenantId, apiKey };
}
