import { createHash, randomUUID } from "node:crypto";
import { costMicros, type PricedUsage } from "./cost.js";
import { IdempotencyKeyReusedError, PaymentFailedError, QuotaExceededError } from "./errors.js";
import { findReachedLimit, neverFits, type Usage } from "./limits.js";
import {
  calendarMonth,
  isOver,
  type ClosedPeriod,
  type OpenPeriod,
  type PeriodStore,
} from "./periods.js";
import type { Plan, PlanId } from "./plans.js";
import type { Prices } from "./prices.js";
import { findAlerts, type NewAlert } from "./usage-alerts.js";

/** Copied from Stripe. Free customers are always active. */
export type SubscriptionStatus = "active" | "past_due" | "unpaid";

/** The four counts don't overlap: a cached input token is not also an input token. */
export interface TokenCounts {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface BillableRequest {
  tenantId: string;
  /** Chosen by the caller. A retry carries the same key as the request it repeats. */
  idempotencyKey: string;
  tokens: TokenCounts;
}

/** What the caller gets back. It is saved with the event, so a retry gets the same answer. */
export interface Answer {
  eventId: string;
  usage: TokenCounts & { apiCalls: 1; totalTokens: number };
  /** What this request cost, at the prices of the moment it was recorded. */
  costMicros: number;
}

export interface NewUsageEvent {
  id: string;
  periodId: string;
  idempotencyKey: string;
  requestHash: string;
  tokens: TokenCounts;
  prices: Prices;
  answer: Answer;
}

/** What this layer needs from the place where usage is saved. */
export interface UsageStore {
  /**
   * Locks the tenant and runs the work. A second request from the same tenant waits until the
   * first is done. Everything in the work is saved together, or nothing is.
   */
  withLockedTenant<Result>(
    tenantId: string,
    work: (usage: TenantUsage) => Promise<Result>,
  ): Promise<Result>;
}

/** The usage of one locked tenant. */
export interface TenantUsage extends PeriodStore {
  findEvent(idempotencyKey: string): Promise<{ requestHash: string; answer: Answer } | undefined>;
  findSubscriptionStatus(): Promise<SubscriptionStatus>;
  findPlan(id: PlanId): Promise<Plan>;
  /** Adds up everything recorded in one period. */
  usedIn(periodId: string): Promise<Usage>;
  /** The last closed periods in which anything was used, with the newest first. */
  findEarlierPeriods(limit: number): Promise<ClosedPeriod[]>;
  /** Adds up each period, with one part for each set of prices. An empty period is left out. */
  pricedUsageIn(periodIds: string[]): Promise<Map<string, PricedUsage[]>>;
  /** Returns the answer as it was saved. */
  saveEvent(event: NewUsageEvent): Promise<Answer>;
  /** Saves the alerts that this period doesn't have yet. A worker sends them. */
  saveAlerts(periodId: string, alerts: NewAlert[], now: Date): Promise<void>;
}

export interface RecordedUsage {
  answer: Answer;
  /** True if this was a retry, so nothing new was recorded. */
  replayed: boolean;
}

/**
 * Records one billable request, if the plan still has room for it. However often it is retried, it
 * counts once. The lock keeps the limit exact: nobody else can use up the room between the check
 * and the save.
 */
export function recordUsage(
  store: UsageStore,
  { tenantId, idempotencyKey, tokens }: BillableRequest,
  now: Date,
  prices: Prices,
): Promise<RecordedUsage> {
  const requestHash = hashRequest(tokens);

  return store.withLockedTenant(tenantId, async (usage) => {
    const earlier = await usage.findEvent(idempotencyKey);
    if (earlier) {
      if (earlier.requestHash !== requestHash) {
        throw new IdempotencyKeyReusedError();
      }
      return { answer: earlier.answer, replayed: true };
    }

    // After the key, so a retry of a recorded request gets its answer even at the limit.
    if ((await usage.findSubscriptionStatus()) !== "active") {
      throw new PaymentFailedError();
    }
    const period = await currentPeriod(usage, now);
    const plan = await usage.findPlan(period.planId);
    const used = await usage.usedIn(period.id);
    const requested = { calls: 1, tokens: totalTokens(tokens) };
    await checkLimits(usage, plan, period, used, requested, now);

    const id = randomUUID();
    const answer = await usage.saveEvent({
      id,
      periodId: period.id,
      idempotencyKey,
      requestHash,
      tokens,
      prices,
      answer: {
        eventId: id,
        usage: { apiCalls: 1, ...tokens, totalTokens: totalTokens(tokens) },
        costMicros: costMicros({ calls: 1, ...tokens }, prices),
      },
    });
    const usedNow = { calls: used.calls + requested.calls, tokens: used.tokens + requested.tokens };
    await usage.saveAlerts(period.id, findAlerts(plan, usedNow), now);
    return { answer, replayed: false };
  });
}

/** Tells a retry apart from a different request that reuses the key. */
export function hashRequest(tokens: TokenCounts): string {
  // Written out in a fixed order, so the order in the request body makes no difference.
  const { inputTokens, cachedInputTokens, outputTokens, reasoningTokens } = tokens;
  return createHash("sha256")
    .update(JSON.stringify({ inputTokens, cachedInputTokens, outputTokens, reasoningTokens }))
    .digest("hex");
}

/** What counts towards the token limit. The cost is not based on it, because prices differ by type. */
export function totalTokens(tokens: TokenCounts): number {
  return (
    tokens.inputTokens + tokens.cachedInputTokens + tokens.outputTokens + tokens.reasoningTokens
  );
}

async function checkLimits(
  usage: TenantUsage,
  plan: Plan,
  period: OpenPeriod,
  used: Usage,
  requested: Usage,
  now: Date,
): Promise<void> {
  const reached = findReachedLimit(plan, used, requested);
  if (!reached) {
    return;
  }

  // A Pro period that is past its end is waiting for Stripe, so I don't know when it will reset.
  const waitingHelps = !neverFits(reached) && now < period.endsAt;
  throw new QuotaExceededError(
    plan,
    reached,
    waitingHelps ? { at: period.endsAt, inSeconds: secondsUntil(period.endsAt, now) } : undefined,
    plan.id === "free" ? await usage.findPlan("pro") : undefined,
  );
}

/** Rounded up, so nobody is told to come back too early. */
function secondsUntil(time: Date, now: Date): number {
  return Math.ceil((time.getTime() - now.getTime()) / 1_000);
}

/** The period that counts now. The first request or usage check of a month opens it. */
export async function currentPeriod(usage: TenantUsage, now: Date): Promise<OpenPeriod> {
  const open = await usage.findOpenPeriod();
  if (open && !isOver(open, now)) {
    return open;
  }
  if (open) {
    await usage.closePeriod(open.id, open.endsAt);
  }
  // Pro periods are opened when Stripe confirms a payment, so this customer is on Free.
  return usage.openPeriod("free", calendarMonth(now));
}
