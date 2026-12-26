import pg, { type Pool, type QueryConfig, type QueryResultRow } from "pg";
import { DatabaseUnavailableError } from "../logic/errors.js";

const QUERY_TIMEOUT_MS = 2_000;

/** Runs one query, and tells "PostgreSQL can't be reached" apart from "my SQL is wrong". */
export async function runQuery<Row extends QueryResultRow>(
  pool: Pool,
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const query: QueryConfig & { query_timeout: number } = {
    text,
    values,
    query_timeout: QUERY_TIMEOUT_MS,
  };
  try {
    return (await pool.query<Row>(query)).rows;
  } catch (error) {
    if (isUnavailable(error)) {
      // Keep only the message: the error object can also carry the connection, password included.
      throw new DatabaseUnavailableError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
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
