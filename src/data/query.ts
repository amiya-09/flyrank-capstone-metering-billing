import pg, { type Pool, type PoolClient, type QueryConfig, type QueryResultRow } from "pg";
import { DatabaseUnavailableError } from "../logic/errors.js";

const QUERY_TIMEOUT_MS = 2_000;

/** Runs one query, and tells "PostgreSQL can't be reached" apart from "my SQL is wrong". */
export async function runQuery<Row extends QueryResultRow>(
  database: Pool | PoolClient,
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const query: QueryConfig & { query_timeout: number } = {
    text,
    values,
    query_timeout: QUERY_TIMEOUT_MS,
  };
  try {
    return (await database.query<Row>(query)).rows;
  } catch (error) {
    throw explain(error);
  }
}

/** Takes one connection out of the pool, for work that needs more than one query. */
export async function connect(pool: Pool): Promise<PoolClient> {
  try {
    return await pool.connect();
  } catch (error) {
    throw explain(error);
  }
}

function explain(error: unknown): unknown {
  if (isUnavailable(error)) {
    // Keep only the message: the error object can also carry the connection, password included.
    return new DatabaseUnavailableError(error instanceof Error ? error.message : String(error));
  }
  return error;
}

function isUnavailable(error: unknown): boolean {
  if (!(error instanceof pg.DatabaseError)) {
    // PostgreSQL never answered: refused, dropped or timed out.
    return true;
  }
  // It answered, but only to say that it is not available:
  // 08 is a broken connection, 53 is out of connections or memory, 57P is shutting down or starting.
  return /^(08|53|57P)/.test(error.code ?? "");
}
