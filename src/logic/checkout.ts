import { AlreadySubscribedError } from "./errors.js";
import type { Plan, PlanId } from "./plans.js";

export interface BillingCustomer {
  id: string;
  name: string;
  planId: PlanId;
  /** Missing until this customer asks for a payment page for the first time. */
  stripeCustomerId: string | undefined;
}

/** What this layer needs from the place where customers are saved. */
export interface BillingStore {
  findCustomer(tenantId: string): Promise<BillingCustomer>;
  /** Keeps the first ID that is saved, and returns the one that is kept. */
  saveStripeCustomerId(tenantId: string, stripeCustomerId: string): Promise<string>;
  findPlan(id: PlanId): Promise<Plan>;
}

export interface NewCheckout {
  customerId: string;
  plan: Plan;
  /** The customer's last page. Asking twice after the same page gives one new page, not two. */
  after: string | undefined;
}

/** What this layer needs from the company that takes the payments. */
export interface Payments {
  /** Returns the ID of the new customer. */
  createCustomer(tenant: { id: string; name: string }): Promise<string>;
  /** The newest payment page of this customer. It has a link only while it can still be paid. */
  findLastCheckout(customerId: string): Promise<{ id: string; url: string | undefined } | undefined>;
  /** True if the customer has a subscription that is running, or that could still start. */
  hasSubscription(customerId: string): Promise<boolean>;
  /** Returns the link to the payment page. */
  createCheckout(checkout: NewCheckout): Promise<string>;
}

/**
 * Finds or makes the page where a customer pays for Pro, and returns its link. It doesn't change
 * the plan. However often a customer asks, there is never more than one page they can pay.
 */
export async function startCheckout(
  store: BillingStore,
  payments: Payments,
  tenantId: string,
): Promise<string> {
  const customer = await store.findCustomer(tenantId);
  if (customer.planId === "pro") {
    throw new AlreadySubscribedError();
  }

  // Saved before the customer pays. Otherwise a payment could arrive that belongs to nobody.
  // Two requests at once can each make a Stripe customer, but both go on with the one that is kept.
  const customerId =
    customer.stripeCustomerId ??
    (await store.saveStripeCustomerId(tenantId, await payments.createCustomer(customer)));

  // The page comes first. If it is paid while I am asking, it is no longer open, and the
  // subscription shows up in the next question. The other way round, I could miss both.
  const last = await payments.findLastCheckout(customerId);
  // My database can still say Free here, because the webhook may not have arrived yet.
  if (await payments.hasSubscription(customerId)) {
    throw new AlreadySubscribedError();
  }
  if (last?.url) {
    return last.url;
  }
  return payments.createCheckout({
    customerId,
    plan: await store.findPlan("pro"),
    after: last?.id,
  });
}
