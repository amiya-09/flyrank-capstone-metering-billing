import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/data/migrate.js";
import { openPeriod } from "./customers.js";
import { createEmptyDatabase, type TestDatabase } from "./test-database.js";

let database: TestDatabase;
let directory: string;

beforeEach(async () => {
  database = await createEmptyDatabase();
  directory = await mkdtemp(join(tmpdir(), "migrations-"));
});

afterEach(async () => {
  await database.drop();
  await rm(directory, { recursive: true });
});

function addFile(name: string, sql: string): Promise<void> {
  return writeFile(join(directory, name), sql);
}

async function notes(): Promise<string[]> {
  const { rows } = await database.pool.query<{ text: string }>("SELECT text FROM notes ORDER BY id");
  return rows.map((row) => row.text);
}

const CREATE_NOTES = "CREATE TABLE notes (id integer GENERATED ALWAYS AS IDENTITY, text text);";

describe("migrate", () => {
  it("runs the files in the order of their numbers", async () => {
    await addFile("002_first_note.sql", "INSERT INTO notes (text) VALUES ('first');");
    await addFile("010_second_note.sql", "INSERT INTO notes (text) VALUES ('second');");
    await addFile("001_create_notes.sql", CREATE_NOTES);

    expect(await migrate(database.pool, directory)).toEqual([
      "001_create_notes.sql",
      "002_first_note.sql",
      "010_second_note.sql",
    ]);
    expect(await notes()).toEqual(["first", "second"]);
  });

  it("runs each file only once, and picks up a new one later", async () => {
    await addFile("001_create_notes.sql", CREATE_NOTES);
    await addFile("002_first_note.sql", "INSERT INTO notes (text) VALUES ('first');");
    await migrate(database.pool, directory);
    await addFile("003_second_note.sql", "INSERT INTO notes (text) VALUES ('second');");

    expect(await migrate(database.pool, directory)).toEqual(["003_second_note.sql"]);
    expect(await notes()).toEqual(["first", "second"]);
  });

  it("changes nothing when one of the files fails, so it can be fixed and run again", async () => {
    await addFile("001_create_notes.sql", CREATE_NOTES);
    await addFile("002_broken.sql", "INSERT INTO notes (no_such_column) VALUES ('first');");

    await expect(migrate(database.pool, directory)).rejects.toThrow("no_such_column");
    const { rows } = await database.pool.query("SELECT to_regclass('notes') AS notes");
    expect(rows).toEqual([{ notes: null }]);

    await addFile("002_broken.sql", "INSERT INTO notes (text) VALUES ('fixed');");
    await migrate(database.pool, directory);
    expect(await notes()).toEqual(["fixed"]);
  });

  it("is safe when two copies of the app start at the same moment", async () => {
    await addFile("001_create_notes.sql", CREATE_NOTES);
    await addFile("002_first_note.sql", "INSERT INTO notes (text) VALUES ('first');");

    await Promise.all([1, 2, 3, 4].map(() => migrate(database.pool, directory)));

    expect(await notes()).toEqual(["first"]);
  });
});

/** Adds a customer the way it was done before customers had an email address. */
async function addOldCustomer(): Promise<string> {
  await database.pool.query("INSERT INTO plans VALUES ('free', 1000, 100000, 0)");
  const { rows } = await database.pool.query<{ id: string }>(
    "INSERT INTO tenants (name) VALUES ('Old customer') RETURNING id",
  );
  return rows[0]!.id;
}

describe("004_create_usage_alerts.sql", () => {
  it("gives the customers from before a made-up address, until the seed command sets the real one", async () => {
    for (const name of ["001_create_tables.sql", "002_save_prices_with_usage.sql"]) {
      await copyFile(`migrations/${name}`, join(directory, name));
    }
    await migrate(database.pool, directory);
    const id = await addOldCustomer();

    await migrate(database.pool);

    const { rows } = await database.pool.query("SELECT email FROM tenants");
    expect(rows).toEqual([{ email: `unknown-${id}@customer.example` }]);
  });
});

describe("002_save_prices_with_usage.sql", () => {
  it("gives the events from before the price list the first prices", async () => {
    const { pool } = database;
    await copyFile("migrations/001_create_tables.sql", join(directory, "001_create_tables.sql"));
    await migrate(pool, directory);
    const tenantId = await addOldCustomer();
    const periodId = await openPeriod(pool, tenantId, "free", {
      startsAt: new Date("2026-01-01T00:00:00Z"),
      endsAt: new Date("2026-02-01T00:00:00Z"),
    });
    await pool.query(
      `INSERT INTO usage_events (tenant_id, period_id, idempotency_key, request_hash, input_tokens,
         cached_input_tokens, output_tokens, reasoning_tokens, response)
       VALUES ($1, $2, 'order-1', repeat('0', 64), 1, 2, 3, 4, '{}')`,
      [tenantId, periodId],
    );

    expect(await migrate(pool)).toContain("002_save_prices_with_usage.sql");

    const { rows } = await pool.query(
      `SELECT call_price_micros, input_price_micros, cached_input_price_micros, output_price_micros
       FROM usage_events`,
    );
    expect(rows).toEqual([
      {
        call_price_micros: 1_000,
        input_price_micros: 2_000_000,
        cached_input_price_micros: 500_000,
        output_price_micros: 10_000_000,
      },
    ]);
  });
});
