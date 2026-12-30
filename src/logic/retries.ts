const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The waits after the first tries. After that, it is one hour each time. */
const FIRST_WAITS = [10 * SECOND, MINUTE, 5 * MINUTE, 15 * MINUTE];
/** About 20 minutes after the first try. By then it is more than a hiccup. */
const ALERT_AT_TRY = FIRST_WAITS.length + 1;
/** One try an hour for 3 days, which is also how long Stripe tries to deliver a message. */
const LAST_TRY = ALERT_AT_TRY + 72;

export interface Failure {
  tries: number;
  error: string;
}

/** What happens after a failed try. An alert means that a person should look. */
export type NextStep =
  | ({ result: "retry"; nextTryAt: Date; alert: boolean } & Failure)
  | ({ result: "failed"; alert: true } & Failure);

/** Decides when a background job tries again, or that it gives up. */
export function afterFailure(earlierFailures: number, error: unknown, now: Date): NextStep {
  const tries = earlierFailures + 1;
  const failure = { tries, error: error instanceof Error ? error.message : String(error) };
  if (tries >= LAST_TRY) {
    return { result: "failed", alert: true, ...failure };
  }
  const nextTryAt = new Date(now.getTime() + (FIRST_WAITS[tries - 1] ?? HOUR));
  return { result: "retry", nextTryAt, alert: tries === ALERT_AT_TRY, ...failure };
}
