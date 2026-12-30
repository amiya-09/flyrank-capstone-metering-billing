import { formatCount, formatTime, PLAN_NAMES } from "./format.js";
import type { Email, UsageAlert } from "./usage-alerts.js";

const COUNTED = {
  calls: { name: "API calls", refused: "New requests are refused" },
  // At this limit, a request without any tokens still goes through.
  tokens: { name: "AI tokens", refused: "New requests that use tokens are refused" },
};

/** Tells a customer how much they have used, what happens next and what they can do. */
export function alertEmail(alert: UsageAlert, now: Date): Email {
  const { id, customerName, email, planId, periodEndsAt, threshold, used, limit } = alert;
  const { name, refused } = COUNTED[alert.counted];
  const all = threshold === 100;

  const usage = `You have used ${formatCount(used)} of ${formatCount(limit)} ${name} on the ${PLAN_NAMES[planId]} plan.`;
  const effect = all
    ? `${refused} until your limit resets.`
    : "Once you reach the limit, new requests are refused.";
  // A Pro period that is past its end is waiting for Stripe, so I don't know when it will reset.
  const reset =
    now < periodEndsAt
      ? `Your limit resets on ${formatTime(periodEndsAt)}.`
      : "Your limit resets once your renewal is confirmed.";
  const upgrade =
    planId === "free" ? " If you need more before then, you can upgrade to Pro." : "";

  return {
    id,
    to: email,
    subject: all ? `You have used all your ${name}` : `You have used at least ${threshold}% of your ${name}`,
    text: `Hello ${customerName},\n\n${usage} ${effect}\n\n${reset}${upgrade}\n`,
  };
}
