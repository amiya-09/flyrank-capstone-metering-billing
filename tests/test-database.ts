import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { migrate } from "../src/data/migrate.js";
import { createPool } from "../src/data/pool.js";

/** The tests use a real PostgreSQL. Docker Compose sets this address for them. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error("TEST_DATABASE_URL is not set. Run: docker compose run --rm test");
  }
  return url;
}

export interface TestDatabase {
  pool: Pool;
  drop(): Promise<void>;
}

/** A new, empty database for one test file, so files that run side by side can't affect each other. */
export async function createEmptyDatabase(): Promise<TestDatabase> {
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  await runOnServer(`CREATE DATABASE ${name}`);

  const url = new URL(testDatabaseUrl());
  url.pathname = `/${name}`;
  const pool = createPool(url.href);

  return {
    pool,
    async drop() {
      await pool.end();
      await runOnServer(`DROP DATABASE ${name}`);
    },
  };
}

/** The same, with all the tables in it. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const database = await createEmptyDatabase();
  await migrate(database.pool);
  return database;
}

async function runOnServer(sql: string): Promise<void> {
  const pool = createPool(testDatabaseUrl());
  try {
    await pool.query(sql);
  } finally {
    await pool.end();
  }
}
