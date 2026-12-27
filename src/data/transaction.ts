import type { Pool, PoolClient } from "pg";
import { DatabaseUnavailableError } from "../logic/errors.js";
import { connect, runQuery } from "./query.js";

/** Runs the work in one transaction: everything in it is saved, or nothing is. */
export async function inTransaction<Result>(
  pool: Pool,
  work: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await connect(pool);
  try {
    await runQuery(client, "BEGIN");
    const result = await work(client);
    await runQuery(client, "COMMIT");
    client.release();
    return result;
  } catch (error) {
    await undo(client, error);
    throw error;
  }
}

async function undo(client: PoolClient, error: unknown): Promise<void> {
  // Giving an error to release() closes this connection, and PostgreSQL then undoes the transaction.
  if (error instanceof DatabaseUnavailableError) {
    client.release(error);
    return;
  }
  // The connection still works, so keep it. Otherwise every refused request would cost a new one.
  try {
    await runQuery(client, "ROLLBACK");
    client.release();
  } catch (rollbackError) {
    client.release(rollbackError as Error);
  }
}
