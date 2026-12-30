import Stripe from "stripe";
import type { NewCheckout, Payments } from "../logic/checkout.js";
import { PaymentsUnavailableError } from "../logic/errors.js";
import type { RunningSubscription, Subscriptions } from "../logic/subscription-sync.js";
import type { SubscriptionStatus } from "../logic/usage.js";

const TIMEOUT_MS = 5_000;

/** 1 cent is 10,000 micro-dollars. */
const MICROS_PER_CENT = 10_000;

/** A subscription in one of these states is over for good. Any other one runs, or could still start. */
const ENDED: readonly string[] = ["canceled", "incomplete_expired"];

/** The only code that talks to Stripe. */
export class StripePayments implements Payments, Subscriptions {
  private readonly stripe: Stripe;

  constructor(
    secretKey: string,
    private readonly successUrl: string,
    /** The tests use this to stand in for Stripe. */
    server: Pick<Stripe.StripeConfig, "host" | "port" | "protocol"> = {},
  ) {
    this.stripe = new Stripe(secretKey, {
      ...server,
      httpClient: Stripe.createFetchHttpClient(),
      timeout: TIMEOUT_MS,
      maxNetworkRetries: 1,
      telemetry: false,
    });
  }

  async createCustomer({ id, name }: { id: string; name: string }): Promise<string> {
    // The tenant ID is only for people who look at the customer in Stripe's dashboard.
    const customer = await ask(() =>
      this.stripe.customers.create({ name, metadata: { tenant_id: id } }),
    );
    return customer.id;
  }

  async findLastCheckout(customerId: string) {
    // Stripe lists the newest first.
    const { data } = await ask(() =>
      this.stripe.checkout.sessions.list({ customer: customerId, limit: 1 }),
    );
    const page = data[0];
    return page && { id: page.id, url: page.status === "open" ? (page.url ?? undefined) : undefined };
  }

  async hasSubscription(customerId: string): Promise<boolean> {
    const subscriptions = await this.listSubscriptions(customerId);
    return subscriptions.some(({ status }) => !ENDED.includes(status));
  }

  async findRunningSubscriptions(customerId: string): Promise<RunningSubscription[]> {
    const subscriptions = await this.listSubscriptions(customerId);
    return subscriptions.flatMap(({ id, status, items }) => {
      if (!isRunning(status)) {
        return [];
      }
      // Pro is the only thing in the subscription, and Stripe keeps the dates on that item.
      const { current_period_start, current_period_end } = items.data[0]!;
      const period = { startsAt: toDate(current_period_start), endsAt: toDate(current_period_end) };
      return [{ id, status, period }];
    });
  }

  /** The newest first. */
  private async listSubscriptions(customerId: string): Promise<Stripe.Subscription[]> {
    // Without a status, Stripe leaves out the cancelled ones, so they can't fill up the list.
    const { data } = await ask(() =>
      this.stripe.subscriptions.list({ customer: customerId, limit: 100 }),
    );
    return data;
  }

  async createCheckout({ customerId, plan, after }: NewCheckout): Promise<string> {
    const cents = plan.monthlyPriceMicros / MICROS_PER_CENT;
    if (!Number.isInteger(cents)) {
      throw new Error("Stripe can only charge a whole number of cents.");
    }
    const page = await ask(() =>
      this.stripe.checkout.sessions.create(
        {
          mode: "subscription",
          customer: customerId,
          // Cards are paid at once. A bank transfer could stay open for days.
          allowed_payment_method_types: ["card"],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "usd",
                unit_amount: cents,
                recurring: { interval: "month" },
                product_data: { name: "Pro plan" },
              },
            },
          ],
          success_url: this.successUrl,
        },
        // Two requests at once have seen the same last page, so Stripe gives both the same new one.
        { idempotencyKey: `checkout-${customerId}-after-${after ?? "none"}` },
      ),
    );
    return page.url!;
  }
}

/** The others have ended, or their first payment never went through. */
function isRunning(status: string): status is SubscriptionStatus {
  return status === "active" || status === "past_due" || status === "unpaid";
}

/** Stripe counts time in seconds. */
function toDate(seconds: number): Date {
  return new Date(seconds * 1_000);
}

/** Tells "Stripe can't answer now" apart from "I asked for something wrong". */
async function ask<Result>(request: () => Promise<Result>): Promise<Result> {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError)) {
      throw error;
    }
    const status = error.statusCode;
    // No status means that no answer came. A 409 means that a twin of this request is still running.
    if (status === undefined || status === 409 || status === 429 || status >= 500) {
      throw new PaymentsUnavailableError(error.message);
    }
    // Keep only the message: the error object also carries what Stripe sent back.
    throw new Error(`Stripe refused the request: ${error.message}`);
  }
}
