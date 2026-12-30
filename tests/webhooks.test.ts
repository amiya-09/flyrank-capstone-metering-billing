import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { Pool } from "pg";
import Stripe from "stripe";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { StripeWebhooks } from "../src/data/stripe-webhooks.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const SECRET = "whsec_only_for_tests";
const MINUTE = 60;

let database: TestDatabase;
let pool: Pool;
let app: Express;
const wakeWorker = vi.fn();

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
  app = buildApp(pool, undefined, { reader: new StripeWebhooks(SECRET), wakeWorker });
});

afterAll(() => database.drop());

beforeEach(() => {
  wakeWorker.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function newEvent(type = "customer.subscription.updated", object: object = { customer: "cus_1" }) {
  return { id: `evt_${randomUUID()}`, object: "event", type, data: { object } };
}

/** Signs the text the way Stripe does. */
function sign(body: string, { secret = SECRET, ageInSeconds = 0 } = {}): string {
  return Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret,
    timestamp: Math.floor(Date.now() / 1_000) - ageInSeconds,
  });
}

function send(body: string, signature: string | undefined = sign(body), to = app) {
  const post = request(to).post("/webhooks/stripe").set("Content-Type", "application/json");
  return (signature === "" ? post : post.set("Stripe-Signature", signature)).send(body);
}

async function savedEvents(id: string) {
  const { rows } = await pool.query(
    "SELECT type, stripe_customer_id, status, attempts FROM stripe_events WHERE id = $1",
    [id],
  );
  return rows;
}

async function countEvents(): Promise<number> {
  return (await pool.query("SELECT count(*)::int AS n FROM stripe_events")).rows[0].n;
}

describe("a message that Stripe has signed", () => {
  it.each([
    "checkout.session.completed",
    "customer.subscription.updated",
    "customer.subscription.deleted",
  ])("is saved for the worker: %s", async (type) => {
    const event = newEvent(type, { customer: "cus_42" });

    // No API key: the signature proves who sent it.
    const response = await send(JSON.stringify(event));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ result: "saved" });
    expect(await savedEvents(event.id)).toEqual([
      { type, stripe_customer_id: "cus_42", status: "pending", attempts: 0 },
    ]);
    expect(wakeWorker).toHaveBeenCalledTimes(1);
  });

  it("is checked on the raw text, so spaces and line breaks don't matter", async () => {
    const event = newEvent();

    expect((await send(JSON.stringify(event, null, 4))).status).toBe(200);
    expect(await savedEvents(event.id)).toHaveLength(1);
  });

  it("can be larger than what other addresses accept", async () => {
    const event = newEvent(undefined, { customer: "cus_1", metadata: "x".repeat(300_000) });

    expect((await send(JSON.stringify(event))).status).toBe(200);
  });

  it("is saved once when it arrives twice", async () => {
    const event = newEvent();
    const body = JSON.stringify(event);
    await send(body);

    const again = await send(body);

    expect(again.status).toBe(200);
    expect(again.body).toEqual({ result: "duplicate" });
    expect(await savedEvents(event.id)).toHaveLength(1);
    expect(wakeWorker).toHaveBeenCalledTimes(1);
  });

  it("is saved once when 20 copies arrive together", async () => {
    const event = newEvent();
    const body = JSON.stringify(event);

    const responses = await Promise.all(Array.from({ length: 20 }, () => send(body)));

    expect(responses.map(({ status }) => status)).toEqual(Array(20).fill(200));
    expect(responses.filter(({ body }) => body.result === "saved")).toHaveLength(1);
    expect(await savedEvents(event.id)).toHaveLength(1);
  });

  it("doesn't start over when a copy arrives after the work is done", async () => {
    const event = newEvent();
    await send(JSON.stringify(event));
    await pool.query("UPDATE stripe_events SET status = 'done' WHERE id = $1", [event.id]);

    await send(JSON.stringify(event));

    expect(await savedEvents(event.id)).toMatchObject([{ status: "done" }]);
  });

  it.each([
    ["of a type I don't use", newEvent("invoice.paid")],
    ["that belongs to no customer", newEvent("checkout.session.completed", { customer: null })],
  ])("is answered with 200 and ignored when it is one %s", async (_name, event) => {
    const response = await send(JSON.stringify(event));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ result: "ignored" });
    expect(await savedEvents(event.id)).toEqual([]);
    expect(wakeWorker).not.toHaveBeenCalled();
  });
});

describe("a message that Stripe has not signed", () => {
  const body = JSON.stringify(newEvent());

  it.each([
    ["has no signature", body, ""],
    ["has a made-up signature", body, `t=${Math.floor(Date.now() / 1_000)},v1=${"0".repeat(64)}`],
    ["has a signature that can't be read", body, "hello"],
    ["was signed with another secret", body, sign(body, { secret: "whsec_of_someone_else" })],
    ["was changed after it was signed", body.replace("cus_1", "cus_2"), sign(body)],
    ["was signed more than 5 minutes ago", body, sign(body, { ageInSeconds: 6 * MINUTE })],
    ["is empty", "", sign(body)],
  ])("gets a 400 and is not saved when it %s", async (_name, sent, signature) => {
    const before = await countEvents();

    const response = await send(sent, signature);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        code: "invalid_signature",
        message: "The signature is missing, wrong or too old, so this message was not accepted.",
      },
    });
    expect(await countEvents()).toBe(before);
    expect(wakeWorker).not.toHaveBeenCalled();
  });
});

describe("when something is missing", () => {
  it("answers 503 when no webhook secret is set, so Stripe sends the message again later", async () => {
    const body = JSON.stringify(newEvent());

    const response = await send(body, sign(body), buildApp(pool));

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("webhooks_not_set_up");
  });

  it("answers 503 when the message can't be saved, and never 200", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const gone = await createTestDatabase();
    const broken = buildApp(gone.pool, undefined, { reader: new StripeWebhooks(SECRET), wakeWorker });
    await gone.drop();

    const response = await send(JSON.stringify(newEvent()), undefined, broken);

    expect(response.status).toBe(503);
    expect(wakeWorker).not.toHaveBeenCalled();
  });
});
