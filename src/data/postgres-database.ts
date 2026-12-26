import type { Pool } from "pg";
import type { Database } from "../logic/health.js";
import { runQuery } from "./query.js";

export class PostgresDatabase implements Database {
  constructor(private readonly pool: Pool) {}

  async ping(): Promise<void> {
    await runQuery(this.pool, "SELECT 1");
  }
}
