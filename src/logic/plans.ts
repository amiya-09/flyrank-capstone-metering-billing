export type PlanId = "free" | "pro";

export interface Plan {
  id: PlanId;
  callLimit: number;
  tokenLimit: number;
  /** 1 dollar is 1,000,000 micro-dollars. */
  monthlyPriceMicros: number;
}

export const PLANS: readonly Plan[] = [
  { id: "free", callLimit: 1_000, tokenLimit: 100_000, monthlyPriceMicros: 0 },
  { id: "pro", callLimit: 10_000, tokenLimit: 1_000_000, monthlyPriceMicros: 29_000_000 },
];
