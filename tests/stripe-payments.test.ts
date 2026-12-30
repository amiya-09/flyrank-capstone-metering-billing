import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StripePayments } from "../src/data/stripe-payments.js";
import { PaymentsUnavailableError } from "../src/logic/errors.js";
import { PLANS } from "../src/logic/plans.js";

const PRO = PLANS.find(({ id }) => id === "pro")!;
const KEY = "sk_test_not_a_real_key";

interface Received {
  method: string;
  path: string;
  params: Record<string, string>;
  idempotencyKey: string | undefined;
}

/** Stands in for Stripe: it writes down what it is sent, and gives the answer a test has set. */
let stripe: Server;
let received: Received[];
let answer: { status: number; body: unknown } | "hang up";
let payments: StripePayments;

beforeEach(async () => {
  received = [];
  stripe = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    const url = new URL(req.url!, "http://stripe");
    received.push({
      method: req.method!,
      path: url.pathname,
      params: Object.fromEntries(new URLSearchParams(body || url.search)),
      idempotencyKey: req.headers["idempotency-key"] as string | undefined,
    });
    if (answer === "hang up") {
      req.socket.destroy();
      return;
    }
    res.writeHead(answer.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => stripe.listen(0, "127.0.0.1", resolve));
  payments = new StripePayments(KEY, "http://localhost:3000/checkout/success", {
    host: "127.0.0.1",
    port: (stripe.address() as AddressInfo).port,
    protocol: "http",
  });
});

afterEach(() => new Promise((resolve) => stripe.close(resolve)));

function list(...data: unknown[]) {
  return { status: 200, body: { object: "list", data, has_more: false } };
}

describe("createCustomer", () => {
  it("sends the name and my tenant ID, and returns Stripe's ID", async () => {
    answer = { status: 200, body: { id: "cus_1", object: "customer" } };

    expect(await payments.createCustomer({ id: "tenant-1", name: "Northwind Books" })).toBe("cus_1");
    expect(received).toMatchObject([
      {
        method: "POST",
        path: "/v1/customers",
        params: { name: "Northwind Books", "metadata[tenant_id]": "tenant-1" },
      },
    ]);
  });
});

describe("createCheckout", () => {
  const page = { id: "cs_1", object: "checkout.session", url: "https://checkout.stripe.com/1" };

  it("asks for a monthly subscription at the plan's price, in cents", async () => {
    answer = { status: 200, body: page };

    const url = await payments.createCheckout({ customerId: "cus_1", plan: PRO, after: undefined });

    expect(url).toBe("https://checkout.stripe.com/1");
    expect(received).toMatchObject([
      {
        method: "POST",
        path: "/v1/checkout/sessions",
        params: {
          mode: "subscription",
          customer: "cus_1",
          success_url: "http://localhost:3000/checkout/success",
          "allowed_payment_method_types[0]": "card",
          "line_items[0][quantity]": "1",
          "line_items[0][price_data][currency]": "usd",
          "line_items[0][price_data][unit_amount]": "2900",
          "line_items[0][price_data][recurring][interval]": "month",
        },
      },
    ]);
  });

  it("sends the same idempotency key until there is a newer page", async () => {
    answer = { status: 200, body: page };

    for (const [customerId, after] of [
      ["cus_1", undefined],
      ["cus_1", undefined],
      ["cus_1", "cs_1"],
      ["cus_2", undefined],
    ] as const) {
      await payments.createCheckout({ customerId, plan: PRO, after });
    }

    const [first, retry, afterFirst, otherCustomer] = received.map((r) => r.idempotencyKey);
    expect(retry).toBe(first);
    expect(new Set([first, afterFirst, otherCustomer]).size).toBe(3);
  });

  it("refuses a price that isn't a whole number of cents", async () => {
    const plan = { ...PRO, monthlyPriceMicros: 29_005_000 };

    await expect(
      payments.createCheckout({ customerId: "cus_1", plan, after: undefined }),
    ).rejects.toThrow("whole number of cents");
    expect(received).toEqual([]);
  });
});

describe("findLastCheckout", () => {
  it("asks for this customer's newest page only", async () => {
    answer = list({ id: "cs_1", status: "open", url: "https://checkout.stripe.com/1" });

    expect(await payments.findLastCheckout("cus_1")).toEqual({
      id: "cs_1",
      url: "https://checkout.stripe.com/1",
    });
    expect(received).toMatchObject([
      { method: "GET", path: "/v1/checkout/sessions", params: { customer: "cus_1", limit: "1" } },
    ]);
  });

  it.each(["complete", "expired"])("gives no link when the page is %s", async (status) => {
    answer = list({ id: "cs_1", status, url: null });

    expect(await payments.findLastCheckout("cus_1")).toEqual({ id: "cs_1", url: undefined });
  });

  it("finds nothing when there never was a page", async () => {
    answer = list();

    expect(await payments.findLastCheckout("cus_1")).toBeUndefined();
  });
});

describe("hasSubscription", () => {
  it.each([
    ["active", true],
    ["trialing", true],
    ["past_due", true],
    ["unpaid", true],
    ["paused", true],
    // The first payment can still go through, so a second page could be paid twice.
    ["incomplete", true],
    ["incomplete_expired", false],
    ["canceled", false],
  ])("treats %s as %s", async (status, expected) => {
    answer = list({ id: "sub_1", status });

    expect(await payments.hasSubscription("cus_1")).toBe(expected);
    expect(received).toMatchObject([
      { method: "GET", path: "/v1/subscriptions", params: { customer: "cus_1" } },
    ]);
  });

  it("finds a live subscription behind an ended one", async () => {
    answer = list({ id: "sub_2", status: "canceled" }, { id: "sub_1", status: "active" });

    expect(await payments.hasSubscription("cus_1")).toBe(true);
  });

  it("finds nothing when there never was one", async () => {
    answer = list();

    expect(await payments.hasSubscription("cus_1")).toBe(false);
  });
});

describe("findRunningSubscriptions", () => {
  // Stripe sends whole seconds, and keeps the dates on the item.
  const items = (start: string, end: string) => ({
    data: [
      { current_period_start: Date.parse(start) / 1_000, current_period_end: Date.parse(end) / 1_000 },
    ],
  });
  const december = items("2026-12-15T10:20:30Z", "2027-01-15T10:20:30Z");

  it("reads the status and the dates of the paid period", async () => {
    answer = list({ id: "sub_1", status: "active", items: december });

    expect(await payments.findRunningSubscriptions("cus_1")).toEqual([
      {
        id: "sub_1",
        status: "active",
        period: {
          startsAt: new Date("2026-12-15T10:20:30Z"),
          endsAt: new Date("2027-01-15T10:20:30Z"),
        },
      },
    ]);
    expect(received).toMatchObject([
      { method: "GET", path: "/v1/subscriptions", params: { customer: "cus_1" } },
    ]);
  });

  it("includes those with a failed payment, and leaves out the ones that never started or ended", async () => {
    answer = list(
      ...["incomplete", "past_due", "canceled", "unpaid", "incomplete_expired", "active"].map(
        (status, index) => ({ id: `sub_${index}`, status, items: december }),
      ),
    );

    const running = await payments.findRunningSubscriptions("cus_1");

    expect(running.map(({ status }) => status)).toEqual(["past_due", "unpaid", "active"]);
  });

  it("finds nothing when there never was one", async () => {
    answer = list();

    expect(await payments.findRunningSubscriptions("cus_1")).toEqual([]);
  });
});

describe("errors", () => {
  it("says that Stripe is unavailable when the connection breaks", async () => {
    answer = "hang up";

    await expect(payments.hasSubscription("cus_1")).rejects.toThrow(PaymentsUnavailableError);
  });

  it.each([409, 429, 500, 503])("says that Stripe is unavailable on a %i", async (status) => {
    answer = { status, body: { error: { type: "api_error", message: "Try later" } } };

    await expect(payments.hasSubscription("cus_1")).rejects.toThrow(PaymentsUnavailableError);
  });

  it.each([400, 401, 403, 404])("treats a %i as my mistake, not as an outage", async (status) => {
    answer = {
      status,
      body: { error: { type: "invalid_request_error", message: "No such customer" } },
    };

    const failure = payments.hasSubscription("cus_1");

    await expect(failure).rejects.toThrow("Stripe refused the request: No such customer");
    await expect(failure).rejects.not.toThrow(PaymentsUnavailableError);
  });
});
