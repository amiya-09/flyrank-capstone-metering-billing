import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inTransaction } from "../src/data/transaction.js";
import { DatabaseUnavailableError } from "../src/logic/errors.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

describe("inTransaction", () => {
  it("survives a connection that is cut off while the work waits for something else", async () => {
    const work = inTransaction(database.pool, async (client) => {
      const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
      await database.pool.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
      // As if waiting for Stripe or a mail server. No query is running, so nobody hears the error.
      // Without a listener for it, Node stops the whole app, and Vitest reports an unhandled error.
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    await expect(work).rejects.toThrow(DatabaseUnavailableError);
  });
});
