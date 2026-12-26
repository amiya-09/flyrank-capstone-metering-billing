import type { Pool, PoolClient } from "pg";

/** Runs the work in one transaction: everything in it is saved, or nothing is. */
export async function inTransaction<Result>(
  pool: Pool,
  work: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    failure = error as Error;
    throw error;
  } finally {
    // Giving the error to release() closes this connection, and PostgreSQL then undoes the transaction.
    client.release(failure);
  }
}
