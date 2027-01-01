import type { NextStep } from "./logic/retries.js";
import type { CheckOutcome } from "./logic/stripe-checks.js";
import type { Outcome } from "./logic/stripe-events.js";
import type { RunningSubscription } from "./logic/subscription-sync.js";
import type { AlertOutcome } from "./logic/usage-alerts.js";

/** What the workers write to the log. A line that starts with ALERT is for me to look at. */

export function reportStripeWork(outcome: Outcome | CheckOutcome): void {
  if ("event" in outcome) {
    reportStripeEvent(outcome);
  } else {
    reportStripeCheck(outcome);
  }
}

export function reportStripeEvent(outcome: Outcome): void {
  const { id, type, customerId } = outcome.event;
  const message = `Stripe message ${id} for customer ${customerId}`;
  switch (outcome.result) {
    case "done":
      console.log(`${message} is done: ${type}`);
      return;
    case "ignored":
      console.log(`${message} is ignored, because I don't know this customer`);
      return;
    default:
      reportFailure(message, outcome);
  }
}

function reportStripeCheck(outcome: CheckOutcome): void {
  const check = `Stripe check for ${outcome.customer.name}`;
  switch (outcome.result) {
    case "same":
      console.log(`${check}: nothing to correct`);
      return;
    case "fixed": {
      const { before, after } = outcome.change;
      const fixed = `${check}: I had ${describePlan(before)}, but Stripe says ${describePlan(after)}. I corrected it.`;
      if (outcome.messageWaiting) {
        console.log(`${fixed} The message about it is still waiting for its next try.`);
      } else {
        console.error(`ALERT: ${fixed} A message from Stripe seems to be lost.`);
      }
      return;
    }
    default:
      reportFailure(check, outcome, "until the next night");
  }
}

function describePlan(subscription: RunningSubscription | undefined): string {
  if (!subscription) {
    return "Free";
  }
  const { status, period } = subscription;
  return `Pro (${status}, ${toDay(period.startsAt)} to ${toDay(period.endsAt)})`;
}

/** For example 2027-01-31 */
function toDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function reportAlert(outcome: AlertOutcome): void {
  const { id, threshold, counted, customerName } = outcome.usageAlert;
  const alert = `Usage alert ${id} (${threshold}% of ${counted}) for ${customerName}`;
  switch (outcome.result) {
    case "sent":
      console.log(`${alert} is sent`);
      return;
    case "skipped":
      console.log(`${alert} is skipped, because its period is over`);
      return;
    default:
      reportFailure(alert, outcome);
  }
}

function reportFailure(what: string, step: NextStep, until = ""): void {
  const { tries, error } = step;
  if (step.result === "failed") {
    const gaveUp = until ? `I gave up ${until}` : "I gave up";
    console.error(`ALERT: ${what} has failed ${tries} times, so ${gaveUp}. Last error: ${error}`);
  } else if (step.alert) {
    console.error(
      `ALERT: ${what} has failed ${tries} times. I will keep trying. Last error: ${error}`,
    );
  } else {
    console.log(`${what} failed. Next try: ${step.nextTryAt.toISOString()}. Error: ${error}`);
  }
}
