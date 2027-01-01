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
  findSubscription(): Promise<RunningSubscription | undefined>;
  /** Moves the tenant to Pro with this subscription, or to Free without one. */
  saveSubscription(subscription: RunningSubscription | undefined): Promise<void>;
}

/** What was wrong here, and what Stripe says. A missing subscription means Free. */
export interface PlanChange {
  before: RunningSubscription | undefined;
  after: RunningSubscription | undefined;
}

/**
 * Makes the plan here the same as at Stripe. It describes a state and not a change, so running it
 * twice does no more than running it once. Returns nothing if the plan was already the same.
 */
export async function copySubscription(
  tenant: TenantPlan,
  running: RunningSubscription[],
  now: Date,
): Promise<PlanChange | undefined> {
  const before = await tenant.findSubscription();
  // Two at once are only possible if someone makes one by hand in Stripe. Staying with the current
  // one keeps the periods from jumping back and forth.
  const after = running.find(({ id }) => id === before?.id) ?? running[0];
  if (isSame(before, after)) {
    return undefined;
  }

  await tenant.saveSubscription(after);
  if (after) {
    await moveToPeriod(tenant, "pro", after.period, now);
  } else {
    await moveToPeriod(tenant, "free", { startsAt: now, endsAt: calendarMonth(now).endsAt }, now);
  }
  return { before, after };
}

function isSame(a: RunningSubscription | undefined, b: RunningSubscription | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.period.startsAt.getTime() === b.period.startsAt.getTime() &&
    a.period.endsAt.getTime() === b.period.endsAt.getTime()
  );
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
  // If only the status has changed, this is the period I have just closed. It opens again with its
  // usage.
  await tenant.openPeriod(planId, period);
}
