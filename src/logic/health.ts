/** What this layer needs from a database. It doesn't know that it is PostgreSQL. */
export interface Database {
  ping(): Promise<void>;
}

export async function isHealthy(database: Database): Promise<boolean> {
  try {
    await database.ping();
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("Health check failed, the database can't be reached:", reason);
    return false;
  }
}
