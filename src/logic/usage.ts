import { createHash, randomUUID } from "node:crypto";
import { IdempotencyKeyReusedError } from "./errors.js";
import { calendarMonth, isOver, type OpenPeriod, type Period } from "./periods.js";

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
}

export interface NewUsageEvent {
  id: string;
  periodId: string;
  idempotencyKey: string;
  requestHash: string;
  tokens: TokenCounts;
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
export interface TenantUsage {
  findEvent(idempotencyKey: string): Promise<{ requestHash: string; answer: Answer } | undefined>;
  findOpenPeriod(): Promise<OpenPeriod | undefined>;
  /** Returns the ID of the new period. */
  openFreePeriod(period: Period): Promise<string>;
  closePeriod(id: string, closedAt: Date): Promise<void>;
  /** Returns the answer as it was saved. */
  saveEvent(event: NewUsageEvent): Promise<Answer>;
}

export interface RecordedUsage {
  answer: Answer;
  /** True if this was a retry, so nothing new was recorded. */
  replayed: boolean;
}

/** Records one billable request. However often it is retried, it counts once. */
export function recordUsage(
  store: UsageStore,
  { tenantId, idempotencyKey, tokens }: BillableRequest,
  now: Date,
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

    const id = randomUUID();
    const answer = await usage.saveEvent({
      id,
      periodId: await currentPeriodId(usage, now),
      idempotencyKey,
      requestHash,
      tokens,
      answer: { eventId: id, usage: { apiCalls: 1, ...tokens, totalTokens: totalTokens(tokens) } },
    });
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
function totalTokens(tokens: TokenCounts): number {
  return (
    tokens.inputTokens + tokens.cachedInputTokens + tokens.outputTokens + tokens.reasoningTokens
  );
}

async function currentPeriodId(usage: TenantUsage, now: Date): Promise<string> {
  const open = await usage.findOpenPeriod();
  if (open && !isOver(open, now)) {
    return open.id;
  }
  if (open) {
    await usage.closePeriod(open.id, open.endsAt);
  }
  // Pro periods are opened when Stripe confirms a payment, so this customer is on Free.
  return usage.openFreePeriod(calendarMonth(now));
}
