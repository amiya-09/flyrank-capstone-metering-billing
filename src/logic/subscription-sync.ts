import { calendarMonth, isOver, type Period, type PeriodStore } from "./periods.js";
import type { PlanId } from "./plans.js";
import type { SubscriptionStatus } from "./usage.js";

/** A subscription at Stripe that has started and has not ended, even if its last payment failed. */
export interface RunningSubscription {
  id: string;
  status: SubscriptionStatus;
  /** The month that the customer has paid for, or should have. */
  period: Period;
}

/** What this layer needs from Stripe. */
export interface Subscriptions {
  /** How things are at this moment, with the newest subscription first. */
  findRunningSubscriptions(customerId: string): Promise<RunningSubscription[]>;
}

/** The plan of one locked tenant. */
export interface TenantPlan extends PeriodStore {
  /** Missing on Free. */
  findSubscriptionId(): Promise<string | undefined>;
  /** Moves the tenant to Pro with this subscription, or to Free without one. */
  saveSubscription(subscription: RunningSubscription | undefined): Promise<void>;
}

/**
 * Makes the plan here the same as at Stripe. It describes a state and not a change, so running it
 * twice does no more than running it once.
 */
export async function copySubscription(
  tenant: TenantPlan,
  running: RunningSubscription[],
  now: Date,
): Promise<void> {
  const currentId = await tenant.findSubscriptionId();
  // Two at once are only possible if someone makes one by hand in Stripe. Staying with the current
  // one keeps the periods from jumping back and forth.
  const subscription = running.find(({ id }) => id === currentId) ?? running[0];

  if (subscription) {
    await tenant.saveSubscription(subscription);
    await moveToPeriod(tenant, "pro", subscription.period, now);
  } else if (currentId) {
    await tenant.saveSubscription(undefined);
    await moveToPeriod(tenant, "free", { startsAt: now, endsAt: calendarMonth(now).endsAt }, now);
  }
}

async function moveToPeriod(
  tenant: TenantPlan,
  planId: PlanId,
  period: Period,
  now: Date,
): Promise<void> {
  const open = await tenant.findOpenPeriod();
  if (open) {
    await tenant.closePeriod(open.id, isOver(open, now) ? open.endsAt : now);
  }
  // If nothing has changed, this is the period I have just closed. It opens again with its usage.
  await tenant.openPeriod(planId, period);
}
