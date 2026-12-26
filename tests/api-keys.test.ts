import { createServer, type AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { createPool } from "../src/data/pool.js";
import { PostgresApiKeys } from "../src/data/postgres-api-keys.js";
import { requireApiKey, tenantIdOf } from "../src/http/api-key.js";
import { generateApiKey, hashApiKey } from "../src/logic/api-keys.js";
import { addCustomer } from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const UNAUTHORIZED = {
  error: {
    code: "invalid_api_key",
    message:
      "The API key is missing, wrong or cancelled. Send it in this header: Authorization: Bearer <api key>",
  },
};

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

/** A small app with one address that says who the caller is. */
function whoAmI() {
  const app = express();
  app.use(requireApiKey(new PostgresApiKeys(database.pool)));
  app.use(express.json());
  app.all("/who-am-i", (_req, res) => {
    res.json({ tenantId: tenantIdOf(res) });
  });
  return app;
}

describe("generateApiKey", () => {
  it("makes a long key that is different every time", () => {
    const first = generateApiKey();

    // 32 random bytes are 43 characters in base64url.
    expect(first).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);
    expect(generateApiKey()).not.toBe(first);
  });
});

describe("hashApiKey", () => {
  it("is SHA-256, so a key that works today still works after an update", () => {
    // From: printf 'mk_example' | sha256sum
    expect(hashApiKey("mk_example")).toBe("d2a173360e5238d7d178a15751e910a8474b3f9e8cdc900d66b66308fbd27d04");
  });
});

describe("the API key check", () => {
  it("knows each customer by their own key", async () => {
    const first = await addCustomer(database.pool);
    const second = await addCustomer(database.pool);

    for (const { apiKey, tenantId } of [first, second]) {
      const response = await request(whoAmI())
        .get("/who-am-i")
        .set("Authorization", `Bearer ${apiKey}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ tenantId });
    }
  });

  it("ignores a tenantId in the body", async () => {
    const caller = await addCustomer(database.pool);
    const victim = await addCustomer(database.pool);

    const response = await request(whoAmI())
      .post("/who-am-i")
      .set("Authorization", `Bearer ${caller.apiKey}`)
      .send({ tenantId: victim.tenantId });

    expect(response.body).toEqual({ tenantId: caller.tenantId });
  });

  it("answers 401 when no key is sent", async () => {
    const response = await request(whoAmI()).get("/who-am-i");

    expect(response.status).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.body).toEqual(UNAUTHORIZED);
  });

  it("answers 401 when the key is wrong, or is not sent as a Bearer key", async () => {
    const { apiKey } = await addCustomer(database.pool);

    for (const header of [
      `Bearer ${generateApiKey()}`,
      `Bearer ${apiKey}x`,
      `Bearer ${hashApiKey(apiKey)}`,
      "Bearer",
      "Bearer ",
      apiKey,
      `Basic ${apiKey}`,
    ]) {
      const response = await request(whoAmI()).get("/who-am-i").set("Authorization", header);

      expect(response.status, header).toBe(401);
      expect(response.body, header).toEqual(UNAUTHORIZED);
    }
  });

  it("answers 401 for a cancelled key, while the customer's other key keeps working", async () => {
    const { apiKey, tenantId } = await addCustomer(database.pool);
    const newKey = generateApiKey();
    await database.pool.query("INSERT INTO api_keys (tenant_id, key_hash) VALUES ($1, $2)", [
      tenantId,
      hashApiKey(newKey),
    ]);
    await database.pool.query("UPDATE api_keys SET revoked_at = now() WHERE key_hash = $1", [
      hashApiKey(apiKey),
    ]);

    const withOldKey = await request(whoAmI())
      .get("/who-am-i")
      .set("Authorization", `Bearer ${apiKey}`);
    const withNewKey = await request(whoAmI())
      .get("/who-am-i")
      .set("Authorization", `Bearer ${newKey}`);

    expect(withOldKey.status).toBe(401);
    expect(withNewKey.body).toEqual({ tenantId });
  });
});

describe("the app", () => {
  it("needs a key everywhere except on /health, even for an address that doesn't exist", async () => {
    const app = buildApp(database.pool);
    const { apiKey } = await addCustomer(database.pool);

    expect((await request(app).get("/health")).status).toBe(200);
    expect((await request(app).get("/nothing-here")).status).toBe(401);
    expect(
      (await request(app).get("/nothing-here").set("Authorization", `Bearer ${apiKey}`)).status,
    ).toBe(404);
  });

  it("answers 503, not 401 or 500, when the database can't be reached to check the key", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const pool = createPool(`postgres://user:s3cret@127.0.0.1:${port}/billing`);

    const response = await request(buildApp(pool))
      .get("/nothing-here")
      .set("Authorization", `Bearer ${generateApiKey()}`);

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("database_unavailable");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/s3cret|mk_/);
    log.mockRestore();
    await pool.end();
  });

  it("still answers 500 for a mistake in my own SQL", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const empty = await createTestDatabase();
    await empty.pool.query("DROP TABLE api_keys");

    const response = await request(buildApp(empty.pool))
      .get("/nothing-here")
      .set("Authorization", `Bearer ${generateApiKey()}`);

    expect(response.status).toBe(500);
    log.mockRestore();
    await empty.drop();
  });
});
