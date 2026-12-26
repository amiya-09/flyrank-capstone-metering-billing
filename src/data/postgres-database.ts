import type { Pool, QueryConfig } from "pg";
import type { Database } from "../logic/health.js";

const PING_TIMEOUT_MS = 2_000;

export class PostgresDatabase implements Database {
  constructor(private readonly pool: Pool) {}

  async ping(): Promise<void> {
    const query: QueryConfig & { query_timeout: number } = {
      text: "SELECT 1",
      query_timeout: PING_TIMEOUT_MS,
    };
    await this.pool.query(query);
  }
}
