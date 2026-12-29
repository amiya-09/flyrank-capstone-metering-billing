import { totalCostMicros, type PricedUsage } from "./cost.js";
import type { Period } from "./periods.js";
import type { PlanId } from "./plans.js";
import {
  currentPeriod,
  totalTokens,
  type SubscriptionStatus,
  type UsageStore,
} from "./usage.js";

/** About a year on Free. The older periods stay in the database. */
const EARLIER_PERIODS = 12;

export interface UsageReport {
  plan: PlanId;
  status: SubscriptionStatus;
  period: Period;
  apiCalls: Allowance;
  tokens: Allowance;
  /** The usage only. The price of the plan is not part of it. */
  costMicros: number;
  /** The newest first, and only those in which anything was used. */
  earlierPeriods: EarlierPeriod[];
}

export interface Allowance {
  used: number;
  limit: number;
  remaining: number;
}

export interface EarlierPeriod {
  plan: PlanId;
  period: Period;
  apiCalls: { used: number };
  tokens: { used: number };
  costMicros: number;
}

/**
 * Adds up what one customer has used. It works at the limit and after a failed payment too,
 * because that is when a customer most needs to look.
 */
export function reportUsage(store: UsageStore, tenantId: string, now: Date): Promise<UsageReport> {
  // Under the same lock as a request, because the first check of a month opens the new period.
  return store.withLockedTenant(tenantId, async (usage) => {
    const status = await usage.findSubscriptionStatus();
    const current = await currentPeriod(usage, now);
    const plan = await usage.findPlan(current.planId);
    const earlier = await usage.findEarlierPeriods(EARLIER_PERIODS);
    const parts = await usage.pricedUsageIn([current.id, ...earlier.map(({ id }) => id)]);

    const { calls, tokens, costMicros } = addUp(parts.get(current.id));
    return {
      plan: plan.id,
      status,
      period: { startsAt: current.startsAt, endsAt: current.endsAt },
      apiCalls: allowance(calls, plan.callLimit),
      tokens: allowance(tokens, plan.tokenLimit),
      costMicros,
      earlierPeriods: earlier.map(({ id, planId, startsAt, endsAt }) => {
        const { calls, tokens, costMicros } = addUp(parts.get(id));
        return {
          plan: planId,
          period: { startsAt, endsAt },
          apiCalls: { used: calls },
          tokens: { used: tokens },
          costMicros,
        };
      }),
    };
  });
}

function addUp(parts: PricedUsage[] = []) {
  return {
    calls: parts.reduce((sum, part) => sum + part.calls, 0),
    tokens: parts.reduce((sum, part) => sum + totalTokens(part), 0),
    costMicros: totalCostMicros(parts),
  };
}

function allowance(used: number, limit: number): Allowance {
  // If I ever lower a limit, a customer can already be over it.
  return { used, limit, remaining: Math.max(0, limit - used) };
}
