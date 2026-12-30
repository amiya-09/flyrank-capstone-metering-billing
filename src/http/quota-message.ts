import type { QuotaExceededError } from "../logic/errors.js";
import { formatCount, formatTime, PLAN_NAMES } from "../logic/format.js";
import { neverFits } from "../logic/limits.js";
import type { Plan } from "../logic/plans.js";

/** Tells a blocked customer why, until when, and what they can do about it. */
export function quotaMessage({ plan, reached, reset, upgrade }: QuotaExceededError): string {
  const { counted, used, requested, limit } = reached;
  const planName = PLAN_NAMES[plan.id];

  if (neverFits(reached)) {
    const problem = `This request needs ${formatCount(requested)} AI tokens, which is more than the ${planName} plan's whole allowance of ${formatCount(limit)}. Waiting won't help.`;
    const wouldFit = upgrade && requested <= upgrade.tokenLimit;
    return wouldFit
      ? `${problem} Send a smaller request, or upgrade to ${PLAN_NAMES[upgrade.id]}, which gives you ${formatCount(upgrade.tokenLimit)}.`
      : `${problem} Send a smaller request.`;
  }

  return [
    counted === "calls"
      ? `You have used ${formatCount(used)} of ${formatCount(limit)} API calls on the ${planName} plan.`
      : `This request needs ${formatCount(requested)} AI tokens, and you have used ${formatCount(used)} of ${formatCount(limit)} on the ${planName} plan.`,
    reset
      ? `Your limit resets on ${formatTime(reset.at)}.`
      : "Your limit resets once your renewal is confirmed.",
    ...(upgrade
      ? [`Upgrading to ${PLAN_NAMES[upgrade.id]} gives you ${formatCount(limitOf(upgrade, counted))}.`]
      : []),
  ].join(" ");
}

function limitOf(plan: Plan, counted: "calls" | "tokens"): number {
  return counted === "calls" ? plan.callLimit : plan.tokenLimit;
}
