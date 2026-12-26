import type { Pool } from "pg";
import type { ApiKeyStore } from "../logic/api-keys.js";
import { runQuery } from "./query.js";

export class PostgresApiKeys implements ApiKeyStore {
  constructor(private readonly pool: Pool) {}

  async findTenantId(keyHash: string): Promise<string | undefined> {
    const rows = await runQuery<{ tenant_id: string }>(
      this.pool,
      "SELECT tenant_id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL",
      [keyHash],
    );
    return rows[0]?.tenant_id;
  }
}
