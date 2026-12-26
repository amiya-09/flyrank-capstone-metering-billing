import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { inTransaction } from "./transaction.js";

const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));

// Any fixed number works, as long as nothing else in this database locks the same one.
const MIGRATION_LOCK = 72_001;

/**
 * Runs the SQL files that this database has not seen yet, in the order of their numbers.
 * All of them share one transaction, so a file that fails leaves the database as it was.
 * Returns the names of the files it ran.
 */
export async function migrate(pool: Pool, directory = MIGRATIONS): Promise<string[]> {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();

  return inTransaction(pool, async (client) => {
    // If two copies of the app start together, the second one waits here for the first.
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const applied = new Set(rows.map((row) => row.name));
    const pending = files.filter((name) => !applied.has(name));

    for (const name of pending) {
      await client.query(await readFile(join(directory, name), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
    return pending;
  });
}
