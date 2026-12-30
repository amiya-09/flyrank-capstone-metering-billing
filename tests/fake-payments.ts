import { randomUUID } from "node:crypto";
import { PaymentsUnavailableError } from "../src/logic/errors.js";
import type { NewCheckout, Payments } from "../src/logic/checkout.js";
import { calendarMonth } from "../src/logic/periods.js";
import type { RunningSubscription, Subscriptions } from "../src/logic/subscription-sync.js";

interface Page {
  id: string;
  customerId: string;
  after: string | undefined;
  priceMicros: number;
  status: "open" | "complete" | "expired";
}

/** Behaves like Stripe as far as this app needs it, but in memory. */
export class FakePayments implements Payments, Subscriptions {
  readonly customers: { id: string; tenantId: string; name: string }[] = [];
  readonly pages: Page[] = [];
  /** The ones that run at this moment. A test ends one by taking it out. */
  subscriptions: (RunningSubscription & { customerId: string })[] = [];
  down = false;
  calls = 0;

  async createCustomer(tenant: { id: string; name: string }) {
    await this.answer();
    const id = `cus_${this.customers.length + 1}_${tenant.id}`;
    this.customers.push({ id, tenantId: tenant.id, name: tenant.name });
    return id;
  }

  async findLastCheckout(customerId: string) {
    await this.answer();
    const page = this.pages.findLast((page) => page.customerId === customerId);
    return page && { id: page.id, url: page.status === "open" ? urlOf(page) : undefined };
  }

  async hasSubscription(customerId: string) {
    await this.answer();
    return this.subscriptions.some((subscription) => subscription.customerId === customerId);
  }

  async findRunningSubscriptions(customerId: string) {
    // Like at Stripe, the answer describes the moment of the question.
    const running = this.subscriptions
      .filter((subscription) => subscription.customerId === customerId)
      .map(({ id, status, period }) => ({ id, status, period }))
      .reverse();
    await this.answer();
    return running;
  }

  /** Adds a subscription without a payment page, and returns it so that a test can change it. */
  subscribe(customerId: string, details: Partial<RunningSubscription> = {}) {
    const subscription = {
      id: `sub_${randomUUID()}`,
      status: "active" as const,
      period: calendarMonth(new Date()),
      ...details,
      customerId,
    };
    this.subscriptions.push(subscription);
    return subscription;
  }

  async createCheckout({ customerId, plan, after }: NewCheckout) {
    await this.answer();
    const same = this.pages.find((page) => page.customerId === customerId && page.after === after);
    if (same) {
      return urlOf(same);
    }
    const page: Page = {
      id: `cs_${this.pages.length + 1}`,
      customerId,
      after,
      priceMicros: plan.monthlyPriceMicros,
      status: "open",
    };
    this.pages.push(page);
    return urlOf(page);
  }

  /** The customer pays on this page. Like at Stripe, a page can be paid only once. */
  pay(url: string): void {
    const page = this.pages.find((page) => urlOf(page) === url);
    if (page?.status !== "open") {
      throw new Error("This page can't be paid.");
    }
    page.status = "complete";
    this.subscribe(page.customerId);
  }

  private async answer(): Promise<void> {
    this.calls++;
    // A real answer takes a moment, so requests that arrive together overlap.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.down) {
      throw new PaymentsUnavailableError("connection refused");
    }
  }
}

function urlOf({ id }: Page): string {
  return `https://checkout.example/${id}`;
}
