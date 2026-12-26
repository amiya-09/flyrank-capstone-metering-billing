import type { Pool } from "pg";
import { generateApiKey, hashApiKey } from "../src/logic/api-keys.js";

export interface TestCustomer {
  tenantId: string;
  apiKey: string;
}

/** Adds a customer with a working API key. */
export async function addCustomer(pool: Pool): Promise<TestCustomer> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO tenants (name) VALUES ('Test customer') RETURNING id",
  );
  const tenantId = rows[0]!.id;
  const apiKey = generateApiKey();
  await pool.query("INSERT INTO api_keys (tenant_id, key_hash) VALUES ($1, $2)", [
    tenantId,
    hashApiKey(apiKey),
  ]);
  return { tenantId, apiKey };
}
