import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { calendarMonth } from "../src/logic/periods.js";
import { addCustomer, upgradeToPro, type TestCustomer } from "./customers.js";
import { FakePayments } from "./fake-payments.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let database: TestDatabase;
let pool: Pool;
let app: Express;
let payments: FakePayments;
let customer: TestCustomer;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterAll(() => database.drop());

beforeEach(async () => {
  payments = new FakePayments();
  app = buildApp(pool, payments);
  customer = await addCustomer(pool);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function checkout(as = customer) {
  return request(app).post("/checkout").set("Authorization", `Bearer ${as.apiKey}`);
}

async function savedCustomerId({ tenantId }: TestCustomer): Promise<string | null> {
  const { rows } = await pool.query("SELECT stripe_customer_id FROM tenants WHERE id = $1", [
    tenantId,
  ]);
  return rows[0].stripe_customer_id;
}

const ALREADY_SUBSCRIBED = {
  error: {
    code: "already_subscribed",
    message: "You already have a Pro subscription, so there is nothing to pay.",
  },
};

describe("POST /checkout", () => {
  it("returns a payment page for Pro at $29", async () => {
    const response = await checkout();

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ url: "https://checkout.example/cs_1" });
    expect(payments.pages).toMatchObject([{ priceMicros: 29_000_000 }]);
  });

  it("saves the Stripe customer before anyone pays, so a payment can be matched later", async () => {
    await checkout();

    expect(payments.customers).toEqual([
      { id: expect.any(String), tenantId: customer.tenantId, name: "Test customer" },
    ]);
    expect(await savedCustomerId(customer)).toBe(payments.customers[0]!.id);
  });

  it("changes nothing in the plan, not even after the payment", async () => {
    const { body } = await checkout();
    payments.pay(body.url);

    const usage = await request(app)
      .get("/usage")
      .set("Authorization", `Bearer ${customer.apiKey}`);
    expect(usage.body).toMatchObject({ plan: "free", apiCalls: { limit: 1_000 } });
  });

  it("needs an API key", async () => {
    expect((await request(app).post("/checkout")).status).toBe(401);
    expect(payments.calls).toBe(0);
  });

  it("takes the customer from the key, and ignores a tenantId in the body", async () => {
    const other = await addCustomer(pool);

    await checkout().send({ tenantId: other.tenantId });

    expect(payments.customers.map(({ tenantId }) => tenantId)).toEqual([customer.tenantId]);
    expect(await savedCustomerId(other)).toBeNull();
  });
});

describe("asking twice", () => {
  it("gives the same page back while it is still open", async () => {
    const first = await checkout();
    const second = await checkout();

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(payments.pages).toHaveLength(1);
    expect(payments.customers).toHaveLength(1);
  });

  it("gives one page to 20 requests that arrive together", async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => checkout()));

    expect(responses.map(({ status }) => status)).toEqual(Array(20).fill(200));
    expect(new Set(responses.map(({ body }) => body.url)).size).toBe(1);
    expect(payments.pages).toHaveLength(1);
  });

  it("answers 409 after the payment, even though the plan is still Free here", async () => {
    const { body } = await checkout();
    payments.pay(body.url);

    const response = await checkout();

    expect(response.status).toBe(409);
    expect(response.body).toEqual(ALREADY_SUBSCRIBED);
    expect(payments.pages).toHaveLength(1);
  });

  it("answers 409 when the payment lands in the middle of the second request", async () => {
    const { body } = await checkout();
    // Paid just before I look at the page. If I had asked for the subscription first, I would have
    // missed it, and seen only a page that is no longer open.
    const looked = payments.findLastCheckout.bind(payments);
    vi.spyOn(payments, "findLastCheckout").mockImplementationOnce(async (customerId) => {
      payments.pay(body.url);
      return looked(customerId);
    });

    expect((await checkout()).status).toBe(409);
    expect(payments.pages).toHaveLength(1);
  });

  it("answers 409 when the page is still open but a subscription exists, made by hand in Stripe", async () => {
    await checkout();
    payments.subscriptions.push(payments.customers[0]!.id);

    expect((await checkout()).status).toBe(409);
  });

  it("gives a new page when the old one has expired", async () => {
    const first = await checkout();
    payments.pages[0]!.status = "expired";

    const second = await checkout();

    expect(second.status).toBe(200);
    expect(second.body.url).not.toBe(first.body.url);
  });

  it("gives a new page to a customer whose earlier subscription has ended", async () => {
    const { body } = await checkout();
    payments.pay(body.url);
    payments.subscriptions.length = 0;

    const response = await checkout();

    expect(response.status).toBe(200);
    expect(response.body.url).not.toBe(body.url);
  });

  it("keeps two customers apart", async () => {
    const other = await addCustomer(pool);

    const mine = await checkout();
    const theirs = await checkout(other);

    expect(theirs.body.url).not.toBe(mine.body.url);
    expect(await savedCustomerId(other)).not.toBe(await savedCustomerId(customer));
  });
});

describe("a customer who is on Pro", () => {
  it.each(["active", "past_due", "unpaid"] as const)(
    "gets a 409 without asking Stripe when the subscription is %s",
    async (status) => {
      await upgradeToPro(pool, customer.tenantId, calendarMonth(new Date()), status);

      const response = await checkout();

      expect(response.status).toBe(409);
      expect(response.body).toEqual(ALREADY_SUBSCRIBED);
      expect(payments.calls).toBe(0);
    },
  );
});

describe("when Stripe doesn't work", () => {
  it("answers 503, and works again once Stripe is back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    payments.down = true;

    const response = await checkout();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        code: "payments_unavailable",
        message: "Stripe can't be reached, so there is no payment page. Please try again shortly.",
      },
    });

    payments.down = false;
    expect((await checkout()).status).toBe(200);
  });

  it("still records usage while Stripe is down", async () => {
    payments.down = true;

    const response = await request(app)
      .post("/generate")
      .set("Authorization", `Bearer ${customer.apiKey}`)
      .set("Idempotency-Key", "order-1")
      .send({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 });

    expect(response.status).toBe(200);
  });

  it("answers 503 when no Stripe key is set", async () => {
    app = buildApp(pool);

    const response = await checkout();

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("payments_not_set_up");
  });
});

describe("GET /checkout/success", () => {
  it("opens without an API key, and doesn't say that the customer is on Pro", async () => {
    const response = await request(app).get("/checkout/success");

    expect(response.status).toBe(200);
    expect(response.text).toContain("Your plan changes to Pro as soon as Stripe confirms the payment");
  });
});
