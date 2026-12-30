import type { PlanId } from "./plans.js";

/** How things are written in a text for a customer. */

export const PLAN_NAMES: Record<PlanId, string> = { free: "Free", pro: "Pro" };

/** For example: 1,000 */
export function formatCount(count: number): string {
  return count.toLocaleString("en-US");
}

/** For example: 1 February 2026 at 00:00 UTC */
export function formatTime(time: Date): string {
  const date = time.toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });
  return `${date} at ${time.toISOString().slice(11, 16)} UTC`;
}
