import { DatabaseUnavailableError } from "./errors.js";
import { afterFailure, type Failure, type NextStep } from "./retries.js";
import { processNextEvent, type Outcome, type StripeEventQueue } from "./stripe-events.js";
import {
  copySubscription,
  type PlanChange,
  type Subscriptions,
  type TenantPlan,
} from "./subscription-sync.js";

/** 03:00 UTC */
const CHECK_HOUR = 3;

export interface CheckedCustomer {
  tenantId: string;
  name: string;
  stripeId: string;
}

/** What this layer needs from the place where the customers are saved. */
export interface StripeCheckQueue {
  /**
   * Runs the work for the customer whose check has been due longest. Everything in the work is saved
   * together, or nothing is. Nobody else copies an answer from Stripe in the meantime, also when two
   * copies of the app run. Returns nothing if no check is due.
   */
  withNextCheck<Result>(
    now: Date,
    work: (job: StripeCheckJob) => Promise<Result>,
  ): Promise<Result | undefined>;
  saveFailure(tenantId: string, failure: Failure, nextCheckAt: Date, now: Date): Promise<void>;
}

export interface StripeCheckJob {
  customer: CheckedCustomer;
  /** How often this check has failed so far */
  failures: number;
  /** Billable requests of this tenant wait from here until the work is saved. */
  lockTenant(): Promise<TenantPlan>;
  /** True if a message from Stripe about this customer is saved but not handled yet. */
  hasWaitingMessage(): Promise<boolean>;
  finish(nextCheckAt: Date): Promise<void>;
}

export type CheckOutcome =
  | { result: "same"; customer: CheckedCustomer }
  | { result: "fixed"; customer: CheckedCustomer; change: PlanChange; messageWaiting: boolean }
  | (NextStep & { customer: CheckedCustomer });

/** The first 03:00 UTC after this moment. */
export function nightAfter(now: Date): Date {
  const night = new Date(now);
  night.setUTCHours(CHECK_HOUR, 0, 0, 0);
  if (night <= now) {
    night.setUTCDate(night.getUTCDate() + 1);
  }
  return night;
}

/**
 * Asks Stripe about one customer, and corrects the plan here if a message about a change never
 * arrived. If a step fails, the customer is checked again later. Returns nothing if no check is due.
 */
export async function checkNextCustomer(
  queue: StripeCheckQueue,
  stripe: Subscriptions,
  now: Date,
): Promise<CheckOutcome | undefined> {
  let job: StripeCheckJob | undefined;
  try {
    return await queue.withNextCheck<CheckOutcome>(now, async (next) => {
      job = next;
      const { customer } = next;
      // Before the lock, so the tenant's requests don't have to wait for Stripe.
      const running = await stripe.findRunningSubscriptions(customer.stripeId);
      const change = await copySubscription(await next.lockTenant(), running, now);
      await next.finish(nightAfter(now));
      return change
        ? { result: "fixed", customer, change, messageWaiting: await next.hasWaitingMessage() }
        : { result: "same", customer };
    });
  } catch (error) {
    // Without the database I can't write down that it failed. The check is still due.
    if (!job || error instanceof DatabaseUnavailableError) {
      throw error;
    }
    return saveFailure(queue, job, error, now);
  }
}

async function saveFailure(
  queue: StripeCheckQueue,
  { customer, failures }: StripeCheckJob,
  error: unknown,
  now: Date,
): Promise<CheckOutcome> {
  const next = afterFailure(failures, error, now);
  if (next.result === "retry") {
    await queue.saveFailure(customer.tenantId, next, next.nextTryAt, now);
  } else {
    // A customer is never given up for good. The next night starts counting from 0.
    await queue.saveFailure(customer.tenantId, { ...next, tries: 0 }, nightAfter(now), now);
  }
  return { ...next, customer };
}

/** Messages from Stripe go first, so a customer who has just paid doesn't wait for all the checks. */
export async function doNextStripeWork(
  events: StripeEventQueue,
  checks: StripeCheckQueue,
  stripe: Subscriptions,
  now: Date,
): Promise<Outcome | CheckOutcome | undefined> {
  return (
    (await processNextEvent(events, stripe, now)) ?? (await checkNextCustomer(checks, stripe, now))
  );
}
