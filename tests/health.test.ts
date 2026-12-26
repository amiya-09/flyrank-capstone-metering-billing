import { createServer, type AddressInfo, type Server } from "node:net";
import type { Pool } from "pg";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool } from "../src/data/pool.js";
import { buildApp } from "../src/app.js";
import { testDatabaseUrl } from "./test-database.js";

const DATABASE_DOWN = {
  error: {
    code: "database_unavailable",
    message: "The database can't be reached. Please try again shortly.",
  },
};

const pools: Pool[] = [];
const servers: Server[] = [];

function openPool(url: string): Pool {
  const pool = createPool(url);
  pools.push(pool);
  return pool;
}

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

describe("GET /health", () => {
  it("answers 200 when PostgreSQL is reachable", async () => {
    const response = await request(buildApp(openPool(testDatabaseUrl()))).get("/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok" });
  });

  it("answers 503 when nothing is listening at the database address", async () => {
    const closed = createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));

    const app = buildApp(openPool(`postgres://user:s3cret@127.0.0.1:${port}/billing`));
    const response = await request(app).get("/health");

    expect(response.status).toBe(503);
    expect(response.body).toEqual(DATABASE_DOWN);
    expect(console.error).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("s3cret");
  });

  it("answers 503 within 5 seconds when the database accepts the call but never replies", async () => {
    const silent = createServer((socket) => socket.on("error", () => {}).resume());
    const port = await listen(silent);

    const startedAt = Date.now();
    const app = buildApp(openPool(`postgres://user:s3cret@127.0.0.1:${port}/billing`));
    const response = await request(app).get("/health");

    expect(response.status).toBe(503);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 10_000);

  it("keeps running when PostgreSQL drops the connection, and recovers", async () => {
    const pool = openPool(testDatabaseUrl());
    const app = buildApp(pool);
    const client = await pool.connect();
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    client.release();

    const dropped = new Promise((resolve) => pool.once("remove", resolve));
    const admin = openPool(testDatabaseUrl());
    await admin.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
    await dropped;

    const response = await request(app).get("/health");
    expect(response.status).toBe(200);
  });
});
