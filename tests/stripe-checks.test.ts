import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { PostgresStripeChecks } from "../src/data/postgres-stripe-checks.js";
import { PostgresStripeEvents } from "../src/data/postgres-stripe-events.js";
import { DatabaseUnavailableError } from "../src/logic/errors.js";
import { calendarMonth, type Period } from "../src/logic/periods.js";
import { checkNextCustomer, doNextStripeWork, nightAfter } from "../src/logic/stripe-checks.js";
import { processNextEvent } from "../src/logic/stripe-events.js";
import { addCustomer, addUsage, type TestCustomer } from "./customers.js";
import { FakePayments } from "./fake-payments.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const DAY = 24 * HOUR;

/** The time the job sees. It is in the current month, because the app itself uses the real time. */
const NOW = new Date();
const LATER = new Date(NOW.getTime() + 10 * SECOND);
const PAID: Period = {
  startsAt: new Date("2026-01-15T10:20:30Z"),
  endsAt: new Date("2026-02-15T10:20:30Z"),
};
const NEXT_PAID: Period = {
  startsAt: PAID.endsAt,
  endsAt: new Date("2026-03-15T10:20:30Z"),
};

let database: TestDatabase;
let pool: Pool;
let checks: PostgresStripeChecks;
let events: PostgresStripeEvents;
let stripe: FakePayments;
let customer: TestCustomer & { stripeId: string };

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterAll(() => database.drop());

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  // Only the customers that the test adds are due.
  await pool.query("UPDATE tenants SET next_stripe_check_at = 'infinity'");
  await pool.query("DELETE FROM stripe_events");
  checks = new PostgresStripeChecks(pool);
  events = new PostgresStripeEvents(pool);
  stripe = new FakePayments();
  customer = await addStripeCustomer();
});

/** A Free customer that Stripe knows, and whose check is due. */
async function addStripeCustomer(dueAt = NOW) {
  const added = await addCustomer(pool);
  const stripeId = `cus_${added.tenantId}`;
  await pool.query(
    "UPDATE tenants SET stripe_customer_id = $2, next_stripe_check_at = $3 WHERE id = $1",
    [added.tenantId, stripeId, dueAt],
  );
  return { ...added, stripeId };
}

const check = (at = NOW) => checkNextCustomer(checks, stripe, at);

/** Saves a message, as the webhook does. */
async function receive(customerId = customer.stripeId): Promise<void> {
  const id = `evt_${randomUUID()}`;
  await events.save({ id, type: "customer.subscription.updated", customerId }, NOW);
}

/** Changes the plan the normal way, through a message from Stripe. */
async function receiveAndWork() {
  await receive();
  expect(await processNextEvent(events, stripe, NOW)).toMatchObject({ result: "done" });
}

async function usage({ apiKey }: TestCustomer = customer) {
  const response = await request(buildApp(pool))
    .get("/usage")
    .set("Authorization", `Bearer ${apiKey}`);
  expect(response.status).toBe(200);
  return response.body;
}

function generate() {
  return request(buildApp(pool))
    .post("/generate")
    .set("Authorization", `Bearer ${customer.apiKey}`)
    .set("Idempotency-Key", randomUUID())
    .send({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 });
}

/** Adds calls to the open period. */
async function use(calls: number): Promise<void> {
  const { rows } = await pool.query(
    "SELECT id FROM usage_periods WHERE tenant_id = $1 AND closed_at IS NULL",
    [customer.tenantId],
  );
  await addUsage(pool, customer.tenantId, rows[0].id, { calls });
}

async function saved({ tenantId }: TestCustomer = customer) {
  const { rows } = await pool.query(
    `SELECT next_stripe_check_at AS next, stripe_check_failures AS failures,
       stripe_check_error AS error
     FROM tenants WHERE id = $1`,
    [tenantId],
  );
  return rows[0];
}

const dates = ({ startsAt, endsAt }: Period) => ({
  startsAt: startsAt.toISOString(),
  endsAt: endsAt.toISOString(),
});

describe("a missed message", () => {
  it("about a payment: the customer moves to Pro, with usage at 0", async () => {
    await usage();
    await use(1_000);
    expect((await generate()).status).toBe(429);
    const { id } = stripe.subscribe(customer.stripeId, { period: PAID });

    expect(await check()).toEqual({
      result: "fixed",
      customer: { tenantId: customer.tenantId, name: "Test customer", stripeId: customer.stripeId },
      change: { before: undefined, after: { id, status: "active", period: PAID } },
      messageWaiting: false,
    });

    expect(await usage()).toMatchObject({
      plan: "pro",
      period: dates(PAID),
      apiCalls: { used: 0, limit: 10_000 },
      earlierPeriods: [{ plan: "free", apiCalls: { used: 1_000 } }],
    });
    expect((await generate()).status).toBe(200);
  });

  it("about a cancellation: the customer goes back to Free", async () => {
    const { id } = stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    stripe.subscriptions = [];

    expect(await check()).toMatchObject({
      result: "fixed",
      change: { before: { id, status: "active", period: PAID }, after: undefined },
    });

    expect(await usage()).toMatchObject({ plan: "free", apiCalls: { limit: 1_000 } });
  });

  it("about a failed payment: the customer gets a 402 and keeps their usage", async () => {
    const subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    await use(200);
    subscription.status = "past_due";

    expect(await check()).toMatchObject({
      result: "fixed",
      change: { before: { status: "active" }, after: { status: "past_due" } },
    });

    expect(await usage()).toMatchObject({ status: "past_due", apiCalls: { used: 200 } });
    expect((await generate()).status).toBe(402);
  });

  it("about a renewal: the customer gets the new month", async () => {
    const subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    await use(200);
    subscription.period = NEXT_PAID;

    expect(await check()).toMatchObject({
      result: "fixed",
      change: { before: { period: PAID }, after: { period: NEXT_PAID } },
    });

    expect(await usage()).toMatchObject({ period: dates(NEXT_PAID), apiCalls: { used: 0 } });
  });

  it("about a new end of the same month: the usage stays", async () => {
    const subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    await use(200);
    subscription.period = { startsAt: PAID.startsAt, endsAt: NEXT_PAID.endsAt };

    expect(await check()).toMatchObject({ result: "fixed" });

    expect(await usage()).toMatchObject({
      period: dates(subscription.period),
      apiCalls: { used: 200 },
    });
  });

  it("about a new start: a new period begins there", async () => {
    const subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    subscription.period = { startsAt: new Date("2026-01-20T00:00:00Z"), endsAt: PAID.endsAt };

    expect(await check()).toMatchObject({ result: "fixed" });

    expect(await usage()).toMatchObject({ period: dates(subscription.period) });
  });

  it("about a second subscription that replaced the first: the new one is saved", async () => {
    stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    stripe.subscriptions = [];
    const { id } = stripe.subscribe(customer.stripeId, { period: PAID });

    expect(await check()).toMatchObject({ result: "fixed", change: { after: { id } } });
  });

  it("changes nothing when it arrives after all", async () => {
    stripe.subscribe(customer.stripeId, { period: PAID });
    await check();
    await use(200);

    await receiveAndWork();

    expect(await usage()).toMatchObject({ plan: "pro", apiCalls: { used: 200 } });
  });
});

describe("a message that isn't lost", () => {
  beforeEach(() => {
    stripe.subscribe(customer.stripeId, { period: PAID });
  });

  it("is noticed while it waits for its next try", async () => {
    stripe.down = true;
    await receive();
    expect(await processNextEvent(events, stripe, NOW)).toMatchObject({ result: "retry" });
    stripe.down = false;

    expect(await check()).toMatchObject({ result: "fixed", messageWaiting: true });
    expect(await usage()).toMatchObject({ plan: "pro" });
  });

  it("is noticed if it arrives while Stripe is answering", async () => {
    const slow = slowStripe();
    const checking = checkNextCustomer(checks, slow, NOW);
    await slow.asked;
    await receive();
    slow.answer();

    expect(await checking).toMatchObject({ result: "fixed", messageWaiting: true });
  });

  it("isn't confused with one that is done, or one for another customer", async () => {
    const other = await addStripeCustomer(LATER);
    stripe.subscriptions = [];
    await receiveAndWork();
    await receive(other.stripeId);
    stripe.subscribe(customer.stripeId, { period: PAID });

    expect(await check()).toMatchObject({ result: "fixed", messageWaiting: false });
  });
});

describe("a plan that is the same at Stripe", () => {
  const lastChange = async () =>
    (
      await pool.query("SELECT xmin, * FROM subscriptions WHERE tenant_id = $1", [customer.tenantId])
    ).rows;

  it("stays as it is on Free", async () => {
    await usage();
    await use(5);
    const before = await lastChange();

    expect(await check()).toMatchObject({ result: "same" });

    expect(await lastChange()).toEqual(before);
    expect(await usage()).toMatchObject({ plan: "free", apiCalls: { used: 5 } });
  });

  it("stays as it is on Pro, with the usage", async () => {
    stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    await use(200);
    const before = await lastChange();

    expect(await check()).toMatchObject({ result: "same" });

    expect(await lastChange()).toEqual(before);
    expect(await usage()).toMatchObject({ plan: "pro", apiCalls: { used: 200 } });
  });
});

describe("when a check is due", () => {
  it.each([
    ["before 3 o'clock", "2027-01-01T02:59:59.999Z", "2027-01-01T03:00:00.000Z"],
    ["at 3 o'clock", "2027-01-01T03:00:00.000Z", "2027-01-02T03:00:00.000Z"],
    ["in the evening", "2027-01-01T23:30:00.000Z", "2027-01-02T03:00:00.000Z"],
    ["on the last day of the year", "2026-12-31T12:00:00.000Z", "2027-01-01T03:00:00.000Z"],
  ])("%s, the next one is at the next 03:00 UTC", (_, now, next) => {
    expect(nightAfter(new Date(now)).toISOString()).toBe(next);
  });

  it("checks each customer once a night", async () => {
    await check();
    expect(await check()).toBeUndefined();
    const tonight = nightAfter(NOW);
    expect(await saved()).toEqual({ next: tonight, failures: 0, error: null });

    expect(await check(new Date(tonight.getTime() - 1))).toBeUndefined();
    expect(await check(tonight)).toMatchObject({ result: "same" });
    expect(await check(tonight)).toBeUndefined();
  });

  it("checks once after the app was off for several nights", async () => {
    await pool.query("UPDATE tenants SET next_stripe_check_at = $2 WHERE id = $1", [
      customer.tenantId,
      new Date(NOW.getTime() - 5 * DAY),
    ]);

    expect(await check()).toMatchObject({ result: "same" });
    expect(await check()).toBeUndefined();
  });

  it("takes the customer who has waited longest first, and then the others", async () => {
    const first = await addStripeCustomer(new Date(NOW.getTime() - SECOND));

    expect(await check()).toMatchObject({ customer: { tenantId: first.tenantId } });
    expect(await check()).toMatchObject({ customer: { tenantId: customer.tenantId } });
    expect(await check()).toBeUndefined();
  });

  it("leaves out a customer that Stripe doesn't know", async () => {
    await pool.query("UPDATE tenants SET stripe_customer_id = NULL WHERE id = $1", [
      customer.tenantId,
    ]);

    expect(await check()).toBeUndefined();
    expect(stripe.calls).toBe(0);
  });
});

describe("when a check fails", () => {
  it("leaves a Pro customer on Pro while Stripe is down, and tries again later", async () => {
    stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    stripe.subscriptions = [];
    stripe.down = true;

    expect(await check()).toMatchObject({
      result: "retry",
      tries: 1,
      customer: { tenantId: customer.tenantId },
    });
    expect(await usage()).toMatchObject({ plan: "pro" });
    expect(await saved()).toEqual({ next: LATER, failures: 1, error: "connection refused" });

    stripe.down = false;
    expect(await check()).toBeUndefined();
    expect(await check(LATER)).toMatchObject({ result: "fixed" });
    expect(await usage()).toMatchObject({ plan: "free" });
    expect(await saved()).toEqual({ next: nightAfter(LATER), failures: 0, error: null });
  });

  it("doesn't hold up the other customers", async () => {
    const other = await addStripeCustomer();
    stripe.subscribe(other.stripeId);
    stripe.down = true;
    await check();
    stripe.down = false;

    // Whichever of the two went first, the other one is still due.
    expect(await check()).toMatchObject({ customer: { name: "Test customer" } });
    expect(await check()).toBeUndefined();
  });

  it("goes on for 3 days, and then starts fresh in the next night", async () => {
    stripe.down = true;
    let at = NOW;
    let outcome = await check(at);
    while (outcome?.result === "retry") {
      at = (await saved()).next;
      outcome = await check(at);
    }

    expect(outcome).toMatchObject({ result: "failed", tries: 77, alert: true });
    expect(await saved()).toEqual({
      next: nightAfter(at),
      failures: 0,
      error: "connection refused",
    });
    stripe.down = false;
    expect(await check(nightAfter(at))).toMatchObject({ result: "same" });
  });

  it("saves nothing when it breaks at the very end, and the next try does all of it", async () => {
    stripe.subscribe(customer.stripeId, { period: PAID });
    await pool.query(`
      CREATE FUNCTION break_down() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'broken on purpose'; END $$;
      CREATE TRIGGER break_down BEFORE UPDATE ON tenants
        FOR EACH ROW WHEN (new.stripe_check_error IS NULL) EXECUTE FUNCTION break_down()`);
    try {
      expect(await check()).toMatchObject({ result: "retry", error: "broken on purpose" });
    } finally {
      await pool.query("DROP TRIGGER break_down ON tenants; DROP FUNCTION break_down()");
    }
    expect(await usage()).toMatchObject({ plan: "free", earlierPeriods: [] });

    expect(await check(LATER)).toMatchObject({ result: "fixed" });
    expect(await usage()).toMatchObject({ plan: "pro" });
  });

  it("doesn't count a try when the database goes away in the middle", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cutOff = {
      async findRunningSubscriptions() {
        await pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database() AND state = 'idle in transaction'`,
        );
        return [];
      },
    };

    await expect(checkNextCustomer(checks, cutOff, NOW)).rejects.toThrow(DatabaseUnavailableError);

    expect(await saved()).toEqual({ next: NOW, failures: 0, error: null });
  });
});

/** Looks the answer up at once, but sends it only when the test says so. */
function slowStripe() {
  let ask = () => {};
  let answer = () => {};
  const asked = new Promise<void>((resolve) => (ask = resolve));
  const answered = new Promise<void>((resolve) => (answer = resolve));
  return {
    asked,
    answer,
    async findRunningSubscriptions(customerId: string) {
      const running = await stripe.findRunningSubscriptions(customerId);
      ask();
      await answered;
      return running;
    },
  };
}

describe("next to other work", () => {
  it("waits while another copy handles a message, so an old answer can't replace a newer one", async () => {
    const subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receive();
    const slow = slowStripe();
    const first = processNextEvent(events, slow, NOW);
    await slow.asked;

    subscription.status = "past_due";
    expect(await check()).toBeUndefined();

    slow.answer();
    expect(await first).toMatchObject({ result: "done" });
    expect(await check()).toMatchObject({ result: "fixed" });
    expect(await usage()).toMatchObject({ status: "past_due" });
  });

  it("keeps another copy from handling a message or the same check", async () => {
    await receive();
    const slow = slowStripe();
    const first = checkNextCustomer(checks, slow, NOW);
    await slow.asked;

    expect(await processNextEvent(events, stripe, NOW)).toBeUndefined();
    expect(await check()).toBeUndefined();

    slow.answer();
    expect(await first).toMatchObject({ result: "same" });
  });

  it("leaves a check done if another copy finished it while this one failed", async () => {
    await check();

    await checks.saveFailure(customer.tenantId, { tries: 1, error: "too late" }, LATER, NOW);

    expect(await saved()).toEqual({ next: nightAfter(NOW), failures: 0, error: null });
  });

  it("lets billable requests through while it waits for Stripe", async () => {
    const slow = slowStripe();
    const waiting = checkNextCustomer(checks, slow, NOW);
    await slow.asked;

    expect((await generate()).status).toBe(200);

    slow.answer();
    expect(await waiting).toMatchObject({ result: "same" });
  });

  it("waits for a billable request that is still being recorded", async () => {
    stripe.subscribe(customer.stripeId);
    const request = await pool.connect();
    try {
      await request.query("BEGIN");
      await request.query("SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE", [customer.tenantId]);
      const checking = check();
      await new Promise((resolve) => setTimeout(resolve, 200));

      // The request opens the first period of the month. The upgrade has to see it, and close it.
      const { startsAt, endsAt } = calendarMonth(NOW);
      await request.query(
        "INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at) VALUES ($1, 'free', $2, $3)",
        [customer.tenantId, startsAt, endsAt],
      );
      await request.query("COMMIT");
      expect(await checking).toMatchObject({ result: "fixed" });
    } finally {
      request.release();
    }
  });

  it("lets a message from Stripe go first, and then goes on with the checks", async () => {
    await receive();
    const next = () => doNextStripeWork(events, checks, stripe, NOW);

    expect(await next()).toMatchObject({ result: "done", event: { customerId: customer.stripeId } });
    expect(await next()).toMatchObject({ result: "same", customer: { tenantId: customer.tenantId } });
    expect(await next()).toBeUndefined();
  });
});
