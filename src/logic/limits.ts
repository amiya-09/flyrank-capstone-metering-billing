import type { Plan } from "./plans.js";

/** What a plan limits. A request is always one call, and also carries its tokens. */
export interface Usage {
  calls: number;
  tokens: number;
}

export interface ReachedLimit {
  counted: "calls" | "tokens";
  used: number;
  requested: number;
  limit: number;
}

/** Finds the limit that this request would go over. Landing exactly on a limit is fine. */
export function findReachedLimit(
  plan: Plan,
  used: Usage,
  requested: Usage,
): ReachedLimit | undefined {
  const limits: ReachedLimit[] = [
    { counted: "calls", used: used.calls, requested: requested.calls, limit: plan.callLimit },
    { counted: "tokens", used: used.tokens, requested: requested.tokens, limit: plan.tokenLimit },
  ];
  // A request that can never fit comes first. Otherwise a customer who is also out of calls
  // would wait for the reset, and only then find out that waiting didn't help.
  return (
    limits.find(neverFits) ?? limits.find(({ used, requested, limit }) => used + requested > limit)
  );
}

/** Larger than the whole allowance, so it wouldn't fit in a new period either. */
export function neverFits({ requested, limit }: ReachedLimit): boolean {
  return requested > limit;
}
