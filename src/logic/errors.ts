import type { ReachedLimit } from "./limits.js";
import type { Plan } from "./plans.js";

/** The database gave no answer. Nothing is wrong with the request, so it is safe to send it again. */
export class DatabaseUnavailableError extends Error {
  override name = "DatabaseUnavailableError";
}

/** The key belongs to another request. That is a mistake by the caller and not a retry. */
export class IdempotencyKeyReusedError extends Error {
  override name = "IdempotencyKeyReusedError";
}

/** The last payment for Pro failed. Waiting doesn't help, but paying does. */
export class PaymentFailedError extends Error {
  override name = "PaymentFailedError";
}

/** The customer already pays for Pro, so a second payment page would charge them twice. */
export class AlreadySubscribedError extends Error {
  override name = "AlreadySubscribedError";
}

/** Stripe gave no answer, or was too busy. It is safe to ask again. */
export class PaymentsUnavailableError extends Error {
  override name = "PaymentsUnavailableError";
}

/** This app was started without a Stripe key. */
export class PaymentsNotSetUpError extends Error {
  override name = "PaymentsNotSetUpError";
}

/** The message doesn't come from Stripe, or it is too old to be sure. */
export class InvalidSignatureError extends Error {
  override name = "InvalidSignatureError";
}

/** This app was started without a webhook secret, so it can't tell real messages from fake ones. */
export class WebhooksNotSetUpError extends Error {
  override name = "WebhooksNotSetUpError";
}

/** The request would go over a limit of the plan. Nothing was saved, so its key is still free. */
export class QuotaExceededError extends Error {
  override name = "QuotaExceededError";

  constructor(
    readonly plan: Plan,
    readonly reached: ReachedLimit,
    /** Missing when waiting won't help, or when only Stripe can say when the next period starts. */
    readonly reset: { at: Date; inSeconds: number } | undefined,
    /** The plan that would give this customer more. Missing on Pro. */
    readonly upgrade: Plan | undefined,
  ) {
    super();
  }
}
