import { alertEmail } from "./alert-email.js";
import type { Usage } from "./limits.js";
import { isOver } from "./periods.js";
import type { Plan, PlanId } from "./plans.js";
import { afterFailure, type NextStep } from "./retries.js";

/** In percent of the limit, with the highest first. */
const THRESHOLDS = [100, 80] as const;

/** Usage that has reached a threshold. */
export interface NewAlert {
  counted: "calls" | "tokens";
  threshold: 80 | 100;
  used: number;
  limit: number;
}

/** A saved alert, with everything the email needs. */
export interface UsageAlert extends NewAlert {
  id: string;
  customerName: string;
  email: string;
  planId: PlanId;
  periodEndsAt: Date;
}

export interface Email {
  /** The same for every copy of one email, so a second copy can be recognised. */
  id: string;
  to: string;
  subject: string;
  text: string;
}

/** What this layer needs from the place that sends emails. */
export interface Mailer {
  send(email: Email): Promise<void>;
}

export interface AlertQueue {
  /**
   * Runs the work for the alert that has waited longest, and saves what the work decides. No other
   * copy of the app can take the same alert in the meantime. Returns nothing if none is due.
   */
  withNextAlert<Result>(
    now: Date,
    work: (job: AlertJob) => Promise<Result>,
  ): Promise<Result | undefined>;
}

export interface AlertJob {
  usageAlert: UsageAlert;
  /** How often this alert has failed so far */
  failures: number;
  /** True once the customer has moved on to another period. */
  periodClosed: boolean;
  markSent(): Promise<void>;
  skip(): Promise<void>;
  saveFailure(next: NextStep): Promise<void>;
}

export type AlertOutcome =
  | { result: "sent" | "skipped"; usageAlert: UsageAlert }
  | (NextStep & { usageAlert: UsageAlert });

/**
 * The alerts that this usage calls for: at most one for calls and one for tokens. It looks at the
 * total and not at the last request, so an alert can't be missed. Saving one twice does nothing.
 */
export function findAlerts(plan: Plan, used: Usage): NewAlert[] {
  const totals = [
    { counted: "calls", used: used.calls, limit: plan.callLimit },
    { counted: "tokens", used: used.tokens, limit: plan.tokenLimit },
  ] as const;
  return totals.flatMap((total) => {
    // Multiplied and not divided, so there is nothing to round.
    const threshold = THRESHOLDS.find((percent) => total.used * 100 >= total.limit * percent);
    return threshold ? [{ ...total, threshold }] : [];
  });
}

/**
 * Sends the next alert. If that fails, it is tried again later. If the app stops between sending
 * and saving, the email is sent a second time, because that is better than not at all.
 */
export function processNextAlert(
  queue: AlertQueue,
  mailer: Mailer,
  now: Date,
): Promise<AlertOutcome | undefined> {
  return queue.withNextAlert<AlertOutcome>(now, async (job) => {
    const { usageAlert } = job;
    // "You have used 80%" would be wrong by now.
    if (job.periodClosed || isOver({ planId: usageAlert.planId, endsAt: usageAlert.periodEndsAt }, now)) {
      await job.skip();
      return { result: "skipped", usageAlert };
    }
    try {
      await mailer.send(alertEmail(usageAlert, now));
    } catch (error) {
      const next = afterFailure(job.failures, error, now);
      await job.saveFailure(next);
      return { ...next, usageAlert };
    }
    await job.markSent();
    return { result: "sent", usageAlert };
  });
}
