import type { NextStep } from "./logic/retries.js";
import type { Outcome } from "./logic/stripe-events.js";
import type { AlertOutcome } from "./logic/usage-alerts.js";

/** What the workers write to the log. A line that starts with ALERT is for me to look at. */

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

function reportFailure(what: string, step: NextStep): void {
  const { tries, error } = step;
  if (step.result === "failed") {
    console.error(`ALERT: ${what} has failed ${tries} times, so I gave up. Last error: ${error}`);
  } else if (step.alert) {
    console.error(
      `ALERT: ${what} has failed ${tries} times. I will keep trying. Last error: ${error}`,
    );
  } else {
    console.log(`${what} failed. Next try: ${step.nextTryAt.toISOString()}. Error: ${error}`);
  }
}
