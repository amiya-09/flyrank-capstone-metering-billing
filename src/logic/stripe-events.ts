import { DatabaseUnavailableError } from "./errors.js";
import { afterFailure, type Failure, type NextStep } from "./retries.js";
import { copySubscription, type Subscriptions, type TenantPlan } from "./subscription-sync.js";

/** A signed message from Stripe. It only tells me whose subscription I have to look up. */
export interface StripeEvent {
  /** Stripe's own ID. A copy of the same message has the same one. */
  id: string;
  type: string;
  customerId: string;
}

/** What this layer needs from the place where Stripe's messages are saved. */
export interface StripeEventInbox {
  /** Returns false if this message was already there. */
  save(event: StripeEvent, now: Date): Promise<boolean>;
}

export interface StripeEventQueue {
  /**
   * Runs the work for the message that has waited longest. Everything in the work is saved together
   * with the message being done, or nothing is. Only one message is worked on at a time, also when
   * two copies of the app run. Returns nothing if no message is due.
   */
  withNextEvent<Result>(
    now: Date,
    work: (job: StripeEventJob) => Promise<Result>,
  ): Promise<Result | undefined>;
  /** Without a next try, the message is given up. */
  saveFailure(event: StripeEvent, failure: Failure, nextTryAt: Date | undefined): Promise<void>;
}

export interface StripeEventJob {
  event: StripeEvent;
  /** How often this message has failed so far */
  failures: number;
  findTenantId(): Promise<string | undefined>;
  /** Billable requests of this tenant wait from here until the work is saved. */
  lockTenant(tenantId: string): Promise<TenantPlan>;
}

export type Outcome =
  | { result: "done" | "ignored"; event: StripeEvent }
  | (NextStep & { event: StripeEvent });

/**
 * Handles one saved message: asks Stripe how things are now, and copies that. If a step fails, the
 * message is tried again later. Returns nothing if no message is due.
 */
export async function processNextEvent(
  queue: StripeEventQueue,
  stripe: Subscriptions,
  now: Date,
): Promise<Outcome | undefined> {
  let job: StripeEventJob | undefined;
  try {
    return await queue.withNextEvent<Outcome>(now, async (next) => {
      job = next;
      const { event } = next;
      const tenantId = await next.findTenantId();
      if (!tenantId) {
        // I save a customer before they can pay, so this one was never mine.
        return { result: "ignored", event };
      }
      // Before the lock, so the tenant's requests don't have to wait for Stripe.
      const running = await stripe.findRunningSubscriptions(event.customerId);
      await copySubscription(await next.lockTenant(tenantId), running, now);
      return { result: "done", event };
    });
  } catch (error) {
    // Without the database I can't write down that it failed. The message is still there.
    if (!job || error instanceof DatabaseUnavailableError) {
      throw error;
    }
    return saveFailure(queue, job, error, now);
  }
}

async function saveFailure(
  queue: StripeEventQueue,
  { event, failures }: StripeEventJob,
  error: unknown,
  now: Date,
): Promise<Outcome> {
  const next = afterFailure(failures, error, now);
  await queue.saveFailure(event, next, next.result === "retry" ? next.nextTryAt : undefined);
  return { ...next, event };
}
