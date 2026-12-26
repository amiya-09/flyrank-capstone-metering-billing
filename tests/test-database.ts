/** The tests use a real PostgreSQL. Docker Compose sets this address for them. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error("TEST_DATABASE_URL is not set. Run: docker compose run --rm test");
  }
  return url;
}
