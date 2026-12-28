import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { Pool, PoolClient } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { calendarMonth } from "../src/logic/periods.js";
import {
  addCustomer,
  addUsage,
  openPeriod,
  upgradeToPro,
  type TestCustomer,
} from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const NO_TOKENS = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
const TOKENS = {
  inputTokens: 1_000,
  cachedInputTokens: 2_000,
  outputTokens: 500,
  reasoningTokens: 300,
};

let database: TestDatabase;
let pool: Pool;
let app: Express;
let customer: TestCustomer;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
  app = buildApp(pool);
});

afterAll(() => database.drop());

beforeEach(async () => {
  customer = await addCustomer(pool);
});

interface Options {
  key?: string;
  body?: unknown;
  as?: TestCustomer;
}

function generate({ key = randomUUID(), body = TOKENS, as = customer }: Options = {}) {
  return request(app)
    .post("/generate")
    .set("Authorization", `Bearer ${as.apiKey}`)
    .set("Idempotency-Key", key)
    .send(body as object);
}

async function eventsOf({ tenantId }: TestCustomer) {
  const { rows } = await pool.query(
    `SELECT id, idempotency_key, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens
     FROM usage_events WHERE tenant_id = $1 ORDER BY created_at`,
    [tenantId],
  );
  return rows;
}

describe("POST /generate", () => {
  it("records one usage event, and says what it recorded and what it costs", async () => {
    const response = await generate({ key: "order-1" });

    expect(response.status).toBe(200);
    expect(response.headers).not.toHaveProperty("idempotent-replayed");
    expect(response.body).toEqual({
      eventId: expect.any(String),
      usage: { apiCalls: 1, ...TOKENS, totalTokens: 3_800 },
      costMicros: 12_000,
    });
    expect(await eventsOf(customer)).toEqual([
      {
        id: response.body.eventId,
        idempotency_key: "order-1",
        input_tokens: 1_000,
        cached_input_tokens: 2_000,
        output_tokens: 500,
        reasoning_tokens: 300,
      },
    ]);
  });

  it("records two events for two different keys, even when the requests look the same", async () => {
    await generate({ key: "order-1" });
    await generate({ key: "order-2" });

    expect(await eventsOf(customer)).toHaveLength(2);
  });

  it("needs an API key", async () => {
    const response = await request(app).post("/generate").set("Idempotency-Key", "a").send(TOKENS);

    expect(response.status).toBe(401);
  });

  it("ignores a tenantId in the body", async () => {
    const victim = await addCustomer(pool);

    const response = await generate({ body: { ...TOKENS, tenantId: victim.tenantId } });

    expect(response.status).toBe(200);
    expect(await eventsOf(customer)).toHaveLength(1);
    expect(await eventsOf(victim)).toEqual([]);
  });
});

describe("a retry", () => {
  it("gets exactly the same answer, and nothing new is recorded", async () => {
    const first = await generate({ key: "order-1" });
    const retry = await generate({ key: "order-1" });

    expect(retry.status).toBe(200);
    expect(retry.text).toBe(first.text);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(await eventsOf(customer)).toHaveLength(1);
  });

  it("is still a retry when the body is written in another order", async () => {
    const first = await generate({ key: "order-1" });
    const retry = await generate({
      key: "order-1",
      body: Object.fromEntries(Object.entries(TOKENS).reverse()),
    });

    expect(retry.text).toBe(first.text);
    expect(await eventsOf(customer)).toHaveLength(1);
  });

  it("counts once when 50 copies arrive at the same moment", async () => {
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => generate({ key: "order-1" })),
    );

    expect(await eventsOf(customer)).toHaveLength(1);
    expect(responses.map((response) => response.status)).toEqual(Array(50).fill(200));
    expect(new Set(responses.map((response) => response.text)).size).toBe(1);
    // Exactly one of them did the work. The other 49 got its answer.
    expect(responses.filter((response) => !response.headers["idempotent-replayed"])).toHaveLength(1);
  });

  it("does not lose any when 50 different requests arrive at the same moment", async () => {
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => generate({ body: NO_TOKENS })),
    );

    expect(responses.map((response) => response.status)).toEqual(Array(50).fill(200));
    expect(await eventsOf(customer)).toHaveLength(50);
  });
});

describe("the same key for a different request", () => {
  it.each(Object.keys(TOKENS))("answers 409 when only %s is different", async (field) => {
    await generate({ key: "order-1" });
    const response = await generate({ key: "order-1", body: { ...TOKENS, [field]: 1 } });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: {
        code: "idempotency_key_reused",
        message:
          "This idempotency key was already used for a different request. Use a new key for each new request.",
      },
    });
    expect(await eventsOf(customer)).toHaveLength(1);
  });

  it("leaves the first request as it was, so its retry still works", async () => {
    const first = await generate({ key: "order-1" });
    await generate({ key: "order-1", body: { ...TOKENS, inputTokens: 1 } });
    const retry = await generate({ key: "order-1" });

    expect(retry.text).toBe(first.text);
  });

  it("ends the transaction and keeps the connection, so a refusal costs nothing", async () => {
    // Taken out first, so it is not the connection that the requests use.
    const watcher = await pool.connect();
    await generate({ key: "order-1" });
    const connections = pool.totalCount;

    await generate({ key: "order-1", body: { ...TOKENS, inputTokens: 1 } });

    expect(pool.totalCount).toBe(connections);
    const { rows } = await watcher.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    );
    watcher.release();
    expect(rows).toEqual([]);
  });
});

describe("two customers with the same key", () => {
  it("get an event each, and never see each other's answer", async () => {
    const other = await addCustomer(pool);

    const mine = await generate({ key: "order-1" });
    const theirs = await generate({ key: "order-1", as: other, body: { ...TOKENS, inputTokens: 7 } });

    expect(theirs.status).toBe(200);
    expect(theirs.headers).not.toHaveProperty("idempotent-replayed");
    expect(theirs.body.usage.inputTokens).toBe(7);
    expect(theirs.body.eventId).not.toBe(mine.body.eventId);
    expect(await eventsOf(customer)).toHaveLength(1);
    expect(await eventsOf(other)).toHaveLength(1);
  });
});

describe("bad input", () => {
  const { reasoningTokens: _, ...withoutReasoning } = TOKENS;

  it.each([
    ["a count is missing", withoutReasoning],
    ["a name is misspelled", { ...withoutReasoning, reasoningToken: 300 }],
    ["a count is negative", { ...TOKENS, inputTokens: -1 }],
    ["a count is not whole", { ...TOKENS, inputTokens: 1.5 }],
    ["a count is text", { ...TOKENS, inputTokens: "1000" }],
    ["a count is null", { ...TOKENS, inputTokens: null }],
    ["a count is too large to store", { ...TOKENS, inputTokens: 1_000_000_001 }],
    ["the body is a list", [1_000, 2_000, 500, 300]],
    ["the body is empty", {}],
  ])("answers 400 when %s, and the key can be used again", async (_case, body) => {
    const response = await generate({ key: "order-1", body });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("invalid_token_counts");
    expect(await eventsOf(customer)).toEqual([]);

    expect((await generate({ key: "order-1" })).status).toBe(200);
  });

  it("names the count that is wrong", async () => {
    const response = await generate({ body: { ...TOKENS, cachedInputTokens: -5 } });

    expect(response.body.error.message).toBe(
      "cachedInputTokens must be a whole number from 0 to 1,000,000,000. All four counts are needed, even when one is 0.",
    );
  });

  it("answers 400 when there is no body, or it isn't sent as JSON", async () => {
    const send = () =>
      request(app)
        .post("/generate")
        .set("Authorization", `Bearer ${customer.apiKey}`)
        .set("Idempotency-Key", "order-1");

    for (const response of [
      await send(),
      await send().set("Content-Type", "text/plain").send(JSON.stringify(TOKENS)),
    ]) {
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe("invalid_token_counts");
    }
  });

  it("accepts 0, and leaves the largest count to the limit check", async () => {
    const zero = await generate({ body: NO_TOKENS });
    const largest = await generate({ body: { ...NO_TOKENS, reasoningTokens: 1_000_000_000 } });

    expect(zero.status).toBe(200);
    expect(zero.body.usage).toMatchObject({ apiCalls: 1, totalTokens: 0 });
    expect(largest.status).toBe(429);
  });

  it("answers 400 when the idempotency key is missing", async () => {
    const response = await request(app)
      .post("/generate")
      .set("Authorization", `Bearer ${customer.apiKey}`)
      .send(TOKENS);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        code: "invalid_idempotency_key",
        message:
          "Send an Idempotency-Key header of 1 to 255 characters. Use a new key for each new request, and the same key to retry one.",
      },
    });
    expect(await eventsOf(customer)).toEqual([]);
  });

  it("accepts a key of 255 characters, and refuses an empty or longer one", async () => {
    expect((await generate({ key: "k".repeat(255) })).status).toBe(200);
    expect((await generate({ key: "k".repeat(256) })).status).toBe(400);
    expect((await generate({ key: "" })).status).toBe(400);
    expect((await generate({ key: "   " })).status).toBe(400);
  });
});

describe("at the limit", () => {
  const month = calendarMonth(new Date());
  const resetDate = `1 ${month.endsAt.toLocaleString("en-GB", { month: "long", timeZone: "UTC" })} ${month.endsAt.getUTCFullYear()}`;

  async function use(usage: Parameters<typeof addUsage>[3]) {
    const period = await openPeriod(pool, customer.tenantId, "free", month);
    await addUsage(pool, customer.tenantId, period, usage);
  }

  it("answers 429 for call 1,001, and explains why, until when and what Pro would give", async () => {
    await use({ calls: 999 });
    expect((await generate()).status).toBe(200);

    const response = await generate();

    expect(response.status).toBe(429);
    expect(response.body).toEqual({
      error: {
        code: "quota_exceeded",
        message: `You have used 1,000 of 1,000 API calls on the Free plan. Your limit resets on ${resetDate} at 00:00 UTC. Upgrading to Pro gives you 10,000.`,
      },
    });
    const secondsLeft = (month.endsAt.getTime() - Date.now()) / 1_000;
    expect(Number(response.headers["retry-after"])).toBeGreaterThanOrEqual(Math.floor(secondsLeft));
    expect(Number(response.headers["retry-after"])).toBeLessThan(secondsLeft + 60);
  });

  it("answers 429 when the tokens don't fit, and says how many the request needs", async () => {
    await use({ inputTokens: 98_000 });

    const response = await generate();

    expect(response.status).toBe(429);
    expect(response.body.error).toEqual({
      code: "quota_exceeded",
      message: `This request needs 3,800 AI tokens, and you have used 98,000 of 100,000 on the Free plan. Your limit resets on ${resetDate} at 00:00 UTC. Upgrading to Pro gives you 1,000,000.`,
    });
  });

  it("doesn't tell the customer to wait when the request could never fit", async () => {
    const response = await generate({ body: { ...NO_TOKENS, outputTokens: 100_001 } });

    expect(response.status).toBe(429);
    expect(response.headers).not.toHaveProperty("retry-after");
    expect(response.body.error).toEqual({
      code: "quota_exceeded",
      message:
        "This request needs 100,001 AI tokens, which is more than the Free plan's whole allowance of 100,000. Waiting won't help. Send a smaller request, or upgrade to Pro, which gives you 1,000,000.",
    });
  });

  it("doesn't suggest Pro for a request that is too large for Pro as well", async () => {
    const response = await generate({ body: { ...NO_TOKENS, outputTokens: 1_000_001 } });

    expect(response.status).toBe(429);
    expect(response.body.error.message).toBe(
      "This request needs 1,000,001 AI tokens, which is more than the Free plan's whole allowance of 100,000. Waiting won't help. Send a smaller request.",
    );
  });

  it("doesn't suggest an upgrade to a Pro customer", async () => {
    const period = await upgradeToPro(pool, customer.tenantId, month);
    await addUsage(pool, customer.tenantId, period, { calls: 10_000 });

    const response = await generate();

    expect(response.status).toBe(429);
    expect(response.body.error.message).toBe(
      `You have used 10,000 of 10,000 API calls on the Pro plan. Your limit resets on ${resetDate} at 00:00 UTC.`,
    );
  });

  it("gives no date to a Pro customer whose renewal is late", async () => {
    const period = await upgradeToPro(pool, customer.tenantId, {
      startsAt: new Date("2026-01-20T09:30:00Z"),
      endsAt: new Date("2026-02-20T09:30:00Z"),
    });
    await addUsage(pool, customer.tenantId, period, { calls: 10_000 });

    const response = await generate();

    expect(response.status).toBe(429);
    expect(response.headers).not.toHaveProperty("retry-after");
    expect(response.body.error.message).toBe(
      "You have used 10,000 of 10,000 API calls on the Pro plan. Your limit resets once your renewal is confirmed.",
    );
  });

  it("still gives the saved answer to a retry of call 1,000", async () => {
    await use({ calls: 999 });
    const first = await generate({ key: "call-1000" });
    expect((await generate()).status).toBe(429);

    const retry = await generate({ key: "call-1000" });

    expect(retry.status).toBe(200);
    expect(retry.text).toBe(first.text);
  });

  it("lets exactly 3 through when 50 calls arrive together and 3 are left", async () => {
    // Fewer than the 10 database connections. With 10 left, a missing lock would go unnoticed.
    await use({ calls: 997 });

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => generate({ body: NO_TOKENS })),
    );

    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([...Array(3).fill(200), ...Array(47).fill(429)]);
    expect(await eventsOf(customer)).toHaveLength(1_000);
  });
});

describe("when a Pro payment has failed", () => {
  it("answers 402 and says what to do", async () => {
    await upgradeToPro(pool, customer.tenantId, calendarMonth(new Date()), "past_due");

    const response = await generate();

    expect(response.status).toBe(402);
    expect(response.headers).not.toHaveProperty("retry-after");
    expect(response.body).toEqual({
      error: {
        code: "payment_failed",
        message:
          "The last payment for your Pro plan failed, so paid requests are on hold. Once the payment goes through, you can send this request again with the same key.",
      },
    });
    expect(await eventsOf(customer)).toEqual([]);
  });
});

describe("when the database fails halfway", () => {
  it("records nothing if the connection breaks before the event is saved, and the retry works", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Holding the customer's row makes the request stop in the middle of its transaction.
    const blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE", [customer.tenantId]);

    const interrupted = generate({ key: "order-1" }).then((response) => response);
    await breakWaitingConnection(blocker);
    expect((await interrupted).status).toBe(503);
    await blocker.query("ROLLBACK");
    blocker.release();
    expect(await eventsOf(customer)).toEqual([]);

    const retry = await generate({ key: "order-1" });
    expect(retry.status).toBe(200);
    expect(retry.headers).not.toHaveProperty("idempotent-replayed");
    expect(await eventsOf(customer)).toHaveLength(1);
    log.mockRestore();
  });

  it("counts once if the event was saved but the confirmation got lost", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const connect = loseNextCommitAnswer(pool);

    const first = await generate({ key: "order-1" });
    expect(first.status).toBe(503);
    expect(await eventsOf(customer)).toHaveLength(1);

    const retry = await generate({ key: "order-1" });
    expect(retry.status).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(await eventsOf(customer)).toHaveLength(1);
    connect.mockRestore();
    log.mockRestore();
  });
});

/** Waits until another connection is stuck on a lock, and closes that one from PostgreSQL's side. */
async function breakWaitingConnection(admin: PoolClient): Promise<void> {
  await vi.waitFor(async () => {
    const { rows } = await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    expect(rows).toHaveLength(1);
  });
}

/** The next transaction really commits, but the app only sees a broken connection. */
function loseNextCommitAnswer(target: Pool) {
  const connect = target.connect.bind(target) as (...args: unknown[]) => Promise<PoolClient>;
  let lost = false;
  return vi.spyOn(target, "connect").mockImplementation(async (...args: unknown[]) => {
    const client = await connect(...args);
    // Single queries pass a callback here. Only transactions wait for the connection itself.
    if (args.length > 0 || lost) {
      return client;
    }
    lost = true;
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(client, "query").mockImplementation(async (...args: unknown[]) => {
      const result = await query(...args);
      if (JSON.stringify(args[0]).includes("COMMIT")) {
        throw new Error("Connection terminated unexpectedly");
      }
      return result;
    });
    return client;
  });
}
