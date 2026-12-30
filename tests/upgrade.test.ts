import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { PostgresStripeEvents } from "../src/data/postgres-stripe-events.js";
import { StripeWebhooks } from "../src/data/stripe-webhooks.js";
import { processNextEvent } from "../src/logic/stripe-events.js";
import { reportStripeEvent } from "../src/worker-log.js";
import { Worker } from "../src/worker.js";
import { addCustomer } from "./customers.js";
import { FakePayments } from "./fake-payments.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

/** The whole path with every part connected. Only Stripe itself is a stand-in. */

const SECRET = "whsec_only_for_tests";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

it("takes a customer from Free to Pro and back, through signed messages only", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { pool } = database;
  const stripe = new FakePayments();
  const events = new PostgresStripeEvents(pool);
  const worker = new Worker({
    lookingFor: "messages from Stripe",
    handleNext: () => processNextEvent(events, stripe, new Date()),
    report: reportStripeEvent,
    breakMs: 1_000_000,
  });
  const app = buildApp(pool, stripe, {
    reader: new StripeWebhooks(SECRET),
    wakeWorker: () => worker.wake(),
  });
  const { apiKey } = await addCustomer(pool);
  const authorization = `Bearer ${apiKey}`;
  const plan = async () =>
    (await request(app).get("/usage").set("Authorization", authorization)).body.plan;
  const checkout = () => request(app).post("/checkout").set("Authorization", authorization);
  const sendFromStripe = (type: string) => {
    const customer = stripe.customers[0]!.id;
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object: { customer } } });
    return request(app)
      .post("/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set(
        "Stripe-Signature",
        Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET }),
      )
      .send(body);
  };

  try {
    stripe.pay((await checkout()).body.url);
    expect(await plan()).toBe("free");

    await sendFromStripe("checkout.session.completed");
    await expect.poll(plan).toBe("pro");
    expect((await checkout()).status).toBe(409);

    stripe.subscriptions = [];
    await sendFromStripe("customer.subscription.deleted");
    await expect.poll(plan).toBe("free");
    expect((await checkout()).status).toBe(200);
  } finally {
    await worker.stop();
  }
});
