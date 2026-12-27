import type { QuotaExceededError } from "../logic/errors.js";
import { neverFits } from "../logic/limits.js";
import type { Plan } from "../logic/plans.js";

const PLAN_NAMES = { free: "Free", pro: "Pro" };

/** Tells a blocked customer why, until when, and what they can do about it. */
export function quotaMessage({ plan, reached, reset, upgrade }: QuotaExceededError): string {
  const { counted, used, requested, limit } = reached;
  const planName = PLAN_NAMES[plan.id];

  if (neverFits(reached)) {
    const problem = `This request needs ${format(requested)} AI tokens, which is more than the ${planName} plan's whole allowance of ${format(limit)}. Waiting won't help.`;
    const wouldFit = upgrade && requested <= upgrade.tokenLimit;
    return wouldFit
      ? `${problem} Send a smaller request, or upgrade to ${PLAN_NAMES[upgrade.id]}, which gives you ${format(upgrade.tokenLimit)}.`
      : `${problem} Send a smaller request.`;
  }

  return [
    counted === "calls"
      ? `You have used ${format(used)} of ${format(limit)} API calls on the ${planName} plan.`
      : `This request needs ${format(requested)} AI tokens, and you have used ${format(used)} of ${format(limit)} on the ${planName} plan.`,
    reset
      ? `Your limit resets on ${formatTime(reset.at)}.`
      : "Your limit resets once your renewal is confirmed.",
    ...(upgrade
      ? [`Upgrading to ${PLAN_NAMES[upgrade.id]} gives you ${format(limitOf(upgrade, counted))}.`]
      : []),
  ].join(" ");
}

function limitOf(plan: Plan, counted: "calls" | "tokens"): number {
  return counted === "calls" ? plan.callLimit : plan.tokenLimit;
}

function format(count: number): string {
  return count.toLocaleString("en-US");
}

/** For example: 1 February 2026 at 00:00 UTC */
function formatTime(time: Date): string {
  const date = time.toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });
  return `${date} at ${time.toISOString().slice(11, 16)} UTC`;
}
