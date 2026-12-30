import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { PostgresStripeEvents } from "../src/data/postgres-stripe-events.js";
import { DatabaseUnavailableError } from "../src/logic/errors.js";
import { calendarMonth, type Period } from "../src/logic/periods.js";
import { processNextEvent } from "../src/logic/stripe-events.js";
import { addCustomer, addUsage, openPeriod, type TestCustomer } from "./customers.js";
import { FakePayments } from "./fake-payments.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The time the job sees. It is in the current month, because the app itself uses the real time. */
const NOW = new Date();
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
  await pool.query("DELETE FROM stripe_events");
  events = new PostgresStripeEvents(pool);
  stripe = new FakePayments();
  customer = await addStripeCustomer();
});

/** A Free customer who has asked for a payment page, so Stripe knows them. */
async function addStripeCustomer() {
  const added = await addCustomer(pool);
  const stripeId = `cus_${added.tenantId}`;
  await pool.query("UPDATE tenants SET stripe_customer_id = $2 WHERE id = $1", [
    added.tenantId,
    stripeId,
  ]);
  return { ...added, stripeId };
}

/** Saves a message, as the webhook does. */
async function receive(customerId = customer.stripeId, at = NOW): Promise<string> {
  const id = `evt_${randomUUID()}`;
  await events.save({ id, type: "customer.subscription.updated", customerId }, at);
  return id;
}

const work = (at = NOW) => processNextEvent(events, stripe, at);

async function receiveAndWork(at = NOW) {
  await receive(customer.stripeId, at);
  const outcome = await work(at);
  expect(outcome).toMatchObject({ result: "done" });
}

async function usage({ apiKey }: TestCustomer = customer) {
  const response = await request(buildApp(pool))
    .get("/usage")
    .set("Authorization", `Bearer ${apiKey}`);
  expect(response.status).toBe(200);
  return response.body;
}

async function openPeriodId({ tenantId }: TestCustomer = customer): Promise<string> {
  const { rows } = await pool.query(
    "SELECT id FROM usage_periods WHERE tenant_id = $1 AND closed_at IS NULL",
    [tenantId],
  );
  return rows[0].id;
}

/** Adds calls to the open period. */
async function use(calls: number): Promise<void> {
  await addUsage(pool, customer.tenantId, await openPeriodId(), { calls });
}

function generate() {
  return request(buildApp(pool))
    .post("/generate")
    .set("Authorization", `Bearer ${customer.apiKey}`)
    .set("Idempotency-Key", randomUUID())
    .send({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 });
}

async function saved(id: string) {
  const { rows } = await pool.query(
    "SELECT status, attempts, next_attempt_at, last_error FROM stripe_events WHERE id = $1",
    [id],
  );
  return rows[0];
}

const dates = ({ startsAt, endsAt }: Period) => ({
  startsAt: startsAt.toISOString(),
  endsAt: endsAt.toISOString(),
});

describe("a customer who has paid", () => {
  it("moves to Pro, with the dates from Stripe and usage at 0", async () => {
    await usage();
    await use(1_000);
    expect((await generate()).status).toBe(429);
    stripe.subscribe(customer.stripeId, { period: PAID });

    await receiveAndWork();

    expect(await usage()).toMatchObject({
      plan: "pro",
      status: "active",
      period: dates(PAID),
      apiCalls: { used: 0, limit: 10_000 },
      tokens: { used: 0, limit: 1_000_000 },
      earlierPeriods: [
        { plan: "free", period: { endsAt: NOW.toISOString() }, apiCalls: { used: 1_000 } },
      ],
    });
    expect((await generate()).status).toBe(200);
  });

  it("moves to Pro even if they never used Free", async () => {
    stripe.subscribe(customer.stripeId);

    await receiveAndWork();

    expect(await usage()).toMatchObject({ plan: "pro", earlierPeriods: [] });
  });

  it("keeps the usage when a second message says the same", async () => {
    stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    await use(200);

    await receiveAndWork();

    expect(await usage()).toMatchObject({ apiCalls: { used: 200 }, earlierPeriods: [] });
  });

  it("closes a Free month that was already over at the end of that month", async () => {
    const lastMonth = calendarMonth(new Date(calendarMonth(NOW).startsAt.getTime() - 1));
    const id = await openPeriod(pool, customer.tenantId, "free", lastMonth);
    await addUsage(pool, customer.tenantId, id, { calls: 3 });
    stripe.subscribe(customer.stripeId);

    await receiveAndWork();

    expect((await usage()).earlierPeriods).toMatchObject([{ period: dates(lastMonth) }]);
  });

  it("doesn't change the plan of anyone else", async () => {
    const other = await addStripeCustomer();
    stripe.subscribe(customer.stripeId);

    await receiveAndWork();

    expect(await usage(other)).toMatchObject({ plan: "free" });
  });
});

describe("a Pro customer", () => {
  let subscription: ReturnType<FakePayments["subscribe"]>;

  beforeEach(async () => {
    subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receiveAndWork();
    await use(200);
  });

  it("starts a new period at 0 when the subscription renews", async () => {
    subscription.period = NEXT_PAID;

    await receiveAndWork();

    expect(await usage()).toMatchObject({
      plan: "pro",
      period: dates(NEXT_PAID),
      apiCalls: { used: 0 },
      earlierPeriods: [{ plan: "pro", apiCalls: { used: 200 } }],
    });
  });

  it.each(["past_due", "unpaid"] as const)(
    "gets a 402 while the subscription is %s, and goes on with the same usage after paying",
    async (status) => {
      subscription.status = status;
      await receiveAndWork();

      expect(await usage()).toMatchObject({ plan: "pro", status, apiCalls: { used: 200 } });
      expect((await generate()).status).toBe(402);

      subscription.status = "active";
      await receiveAndWork();

      expect(await usage()).toMatchObject({ status: "active", apiCalls: { used: 200 } });
      expect((await generate()).status).toBe(200);
    },
  );

  it("goes back to Free when the subscription ends, with a period from now to the end of the month", async () => {
    stripe.subscriptions = [];

    await receiveAndWork();

    expect(await usage()).toMatchObject({
      plan: "free",
      status: "active",
      period: dates({ startsAt: NOW, endsAt: calendarMonth(NOW).endsAt }),
      apiCalls: { used: 0, limit: 1_000 },
      earlierPeriods: [{ plan: "pro", apiCalls: { used: 200 } }],
    });
  });

  it("stays on Free when an older message arrives after the end", async () => {
    stripe.subscriptions = [];
    await receiveAndWork();
    await use(7);

    await receiveAndWork();

    expect(await usage()).toMatchObject({ plan: "free", apiCalls: { used: 7 } });
  });

  it("can subscribe again later", async () => {
    stripe.subscriptions = [];
    await receiveAndWork();
    stripe.subscribe(customer.stripeId, { period: NEXT_PAID });

    await receiveAndWork();

    expect(await usage()).toMatchObject({ plan: "pro", period: dates(NEXT_PAID) });
  });

  it("stays on Pro when an old subscription ends but a new one runs", async () => {
    stripe.subscriptions = [];
    stripe.subscribe(customer.stripeId, { period: NEXT_PAID });

    await receiveAndWork();

    expect(await usage()).toMatchObject({ plan: "pro", period: dates(NEXT_PAID) });
  });

  it("keeps the current subscription while it runs, even if there is a second one", async () => {
    stripe.subscribe(customer.stripeId, { period: NEXT_PAID });

    await receiveAndWork();

    expect(await usage()).toMatchObject({ period: dates(PAID), apiCalls: { used: 200 } });
  });

  it("keeps the usage when only the end of the period moves", async () => {
    subscription.period = { startsAt: PAID.startsAt, endsAt: NEXT_PAID.endsAt };

    await receiveAndWork();

    expect(await usage()).toMatchObject({
      period: dates(subscription.period),
      apiCalls: { used: 200 },
      earlierPeriods: [],
    });
  });

  it("gets the old usage back, and not a new allowance, when an earlier period comes back", async () => {
    subscription.period = NEXT_PAID;
    await receiveAndWork();
    subscription.period = PAID;

    await receiveAndWork();

    expect(await usage()).toMatchObject({ period: dates(PAID), apiCalls: { used: 200 } });
  });
});

describe("a message that changes nothing", () => {
  it("leaves a Free customer alone when the first payment didn't go through", async () => {
    await usage();
    await use(5);

    await receiveAndWork();

    expect(await usage()).toMatchObject({
      plan: "free",
      period: dates(calendarMonth(NOW)),
      apiCalls: { used: 5 },
    });
  });

  it("is ignored without asking Stripe when I don't know the customer", async () => {
    const id = await receive("cus_unknown");

    expect(await work()).toMatchObject({ result: "ignored", event: { id } });
    expect(await saved(id)).toMatchObject({ status: "done" });
    expect(stripe.calls).toBe(0);
  });

  it("waits its turn: the one that arrived first goes first", async () => {
    const second = await receive(customer.stripeId, NOW);
    const first = await receive(customer.stripeId, new Date(NOW.getTime() - SECOND));

    expect(await work()).toMatchObject({ event: { id: first } });
    expect(await work()).toMatchObject({ event: { id: second } });
  });

  it("isn't handled twice", async () => {
    await receiveAndWork();

    expect(await work()).toBeUndefined();
  });
});

describe("when a step fails", () => {
  beforeEach(() => {
    stripe.subscribe(customer.stripeId, { period: PAID });
  });

  it("leaves the plan alone while Stripe is down, and changes it once Stripe is back", async () => {
    stripe.down = true;
    const id = await receive();

    expect(await work()).toMatchObject({ result: "retry", tries: 1, alert: false });
    expect(await usage()).toMatchObject({ plan: "free" });
    expect(await saved(id)).toMatchObject({ status: "pending", last_error: "connection refused" });

    stripe.down = false;
    expect(await work()).toBeUndefined();
    expect(await work(new Date(NOW.getTime() + 10 * SECOND))).toMatchObject({ result: "done" });
    expect(await usage()).toMatchObject({ plan: "pro" });
  });

  it("waits longer each time, alerts at try 5, goes on for 3 days, then alerts and gives up", async () => {
    stripe.down = true;
    const id = await receive();
    const outcomes = [];
    const waits = [];
    let at = NOW;

    for (;;) {
      const outcome = await work(at);
      outcomes.push(outcome!);
      if (outcome?.result !== "retry") {
        break;
      }
      const next: Date = (await saved(id)).next_attempt_at;
      waits.push(next.getTime() - at.getTime());
      at = next;
    }

    expect(waits.slice(0, 5)).toEqual([10 * SECOND, MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR]);
    expect(new Set(waits.slice(5))).toEqual(new Set([HOUR]));
    expect(outcomes.flatMap((outcome, index) => ("alert" in outcome && outcome.alert ? [index + 1] : [])))
      .toEqual([5, outcomes.length]);
    expect(at.getTime() - NOW.getTime()).toBeGreaterThanOrEqual(3 * DAY);
    expect(at.getTime() - NOW.getTime()).toBeLessThan(3 * DAY + HOUR);
    expect(outcomes.at(-1)).toMatchObject({ result: "failed", alert: true });
    expect(await saved(id)).toMatchObject({ status: "failed", attempts: outcomes.length });
    expect(await work(new Date(at.getTime() + DAY))).toBeUndefined();
  });

  it("doesn't hold up the messages of other customers", async () => {
    const other = await addStripeCustomer();
    stripe.subscribe(other.stripeId);
    stripe.down = true;
    await receive();
    await work();
    stripe.down = false;
    await receive(other.stripeId);

    expect(await work()).toMatchObject({ result: "done" });
    expect(await usage(other)).toMatchObject({ plan: "pro" });
  });

  it("saves nothing when it breaks at the very end, and the next try does all of it", async () => {
    const id = await receive();
    await pool.query(`
      CREATE FUNCTION break_down() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'broken on purpose'; END $$;
      CREATE TRIGGER break_down BEFORE UPDATE ON stripe_events
        FOR EACH ROW WHEN (new.status = 'done') EXECUTE FUNCTION break_down()`);
    try {
      expect(await work()).toMatchObject({ result: "retry", error: "broken on purpose" });
    } finally {
      await pool.query("DROP TRIGGER break_down ON stripe_events; DROP FUNCTION break_down()");
    }
    expect(await usage()).toMatchObject({ plan: "free", earlierPeriods: [] });

    await work(new Date(NOW.getTime() + 10 * SECOND));

    expect(await saved(id)).toMatchObject({ status: "done", attempts: 2 });
    expect(await usage()).toMatchObject({ plan: "pro", apiCalls: { used: 0 } });
  });

  it("doesn't count a try when the database goes away in the middle", async () => {
    const id = await receive();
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

    await expect(processNextEvent(events, cutOff, NOW)).rejects.toThrow(DatabaseUnavailableError);

    expect(await saved(id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(await work()).toMatchObject({ result: "done" });
  });

  it("says so when the database is away from the start", async () => {
    const gone = await createTestDatabase();
    await gone.drop();

    await expect(
      processNextEvent(new PostgresStripeEvents(gone.pool), stripe, NOW),
    ).rejects.toThrow(DatabaseUnavailableError);
  });
});

describe("two copies of the app", () => {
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

  it("handle one message at a time, so an old answer from Stripe can't replace a newer one", async () => {
    const subscription = stripe.subscribe(customer.stripeId, { period: PAID });
    await receive();
    await receive();
    // The first copy has asked Stripe, and is still waiting for the answer.
    const slow = slowStripe();
    const first = processNextEvent(events, slow, NOW);
    await slow.asked;

    subscription.status = "past_due";
    expect(await work()).toBeUndefined();

    slow.answer();
    expect(await first).toMatchObject({ result: "done" });
    expect(await work()).toMatchObject({ result: "done" });
    expect(await usage()).toMatchObject({ status: "past_due" });
  });

  it("leave a message done if one of them finished it while the other one failed", async () => {
    const id = await receive();
    const { event } = (await work())!;

    await events.saveFailure(event, { tries: 1, error: "too late" }, NOW);

    expect(await saved(id)).toMatchObject({ status: "done", last_error: null });
  });

  it("wait for a billable request that is still being recorded", async () => {
    stripe.subscribe(customer.stripeId);
    await receive();
    const request = await pool.connect();
    try {
      await request.query("BEGIN");
      await request.query("SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE", [customer.tenantId]);
      let finished = false;
      const working = work().then((outcome) => {
        finished = true;
        return outcome;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(finished).toBe(false);

      // The request opens the first period of the month. The upgrade has to see it, and close it.
      const { startsAt, endsAt } = calendarMonth(NOW);
      await request.query(
        "INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at) VALUES ($1, 'free', $2, $3)",
        [customer.tenantId, startsAt, endsAt],
      );
      await request.query("COMMIT");
      expect(await working).toMatchObject({ result: "done" });
    } finally {
      request.release();
    }
  });

  it("let billable requests through while they wait for Stripe", async () => {
    await receive();
    const slow = slowStripe();
    const waiting = processNextEvent(events, slow, NOW);
    await slow.asked;

    expect((await generate()).status).toBe(200);

    slow.answer();
    expect(await waiting).toMatchObject({ result: "done" });
  });
});
