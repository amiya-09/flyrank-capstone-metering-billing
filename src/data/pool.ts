import pg from "pg";

const CONNECT_TIMEOUT_MS = 2_000;

export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });

  // Without this listener, Node stops the whole app when PostgreSQL drops an unused connection.
  // The pool has already thrown the broken connection away and opens a new one when needed.
  // Log only the message: the error object also carries the connection, password included.
  pool.on("error", (error) => {
    console.error("Lost an unused database connection:", error.message);
  });

  // The same goes for a connection that is in use but idle, for example while a transaction waits for
  // Stripe or the mail server. Nothing to log here: the next query on it fails and says why.
  pool.on("connect", (client) => {
    client.on("error", () => {});
  });

  return pool;
}
