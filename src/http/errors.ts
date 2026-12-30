import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import {
  AlreadySubscribedError,
  DatabaseUnavailableError,
  IdempotencyKeyReusedError,
  InvalidSignatureError,
  PaymentFailedError,
  PaymentsNotSetUpError,
  PaymentsUnavailableError,
  QuotaExceededError,
  WebhooksNotSetUpError,
} from "../logic/errors.js";
import { quotaMessage } from "./quota-message.js";

/** Something in the request is missing or wrong. The caller sees the message, and gets a 400. */
export class BadRequestError extends Error {
  override name = "BadRequestError";

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Every error the API sends has this shape: a code for programs and a message for people. */
export function sendError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

export function sendDatabaseUnavailable(res: Response): void {
  sendError(
    res,
    503,
    "database_unavailable",
    "The database can't be reached. Please try again shortly.",
  );
}

export const notFoundHandler: RequestHandler = (req, res) => {
  sendError(res, 404, "not_found", `There is nothing at ${req.method} ${req.path}.`);
};

/** Express calls this for anything thrown on the way. It needs all four parameters. */
export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error?.type === "entity.parse.failed") {
    sendError(res, 400, "invalid_json", "The request body is not valid JSON.");
    return;
  }
  if (error?.type === "entity.too.large") {
    sendError(res, 413, "body_too_large", "The request body is too large.");
    return;
  }
  if (error?.status >= 400 && error?.status < 500) {
    sendError(res, error.status, "bad_request", "The request could not be read.");
    return;
  }

  if (error instanceof BadRequestError) {
    sendError(res, 400, error.code, error.message);
    return;
  }
  if (error instanceof IdempotencyKeyReusedError) {
    sendError(
      res,
      409,
      "idempotency_key_reused",
      "This idempotency key was already used for a different request. Use a new key for each new request.",
    );
    return;
  }
  if (error instanceof PaymentFailedError) {
    sendError(
      res,
      402,
      "payment_failed",
      "The last payment for your Pro plan failed, so paid requests are on hold. Once the payment goes through, you can send this request again with the same key.",
    );
    return;
  }
  if (error instanceof QuotaExceededError) {
    if (error.reset) {
      res.set("Retry-After", String(error.reset.inSeconds));
    }
    sendError(res, 429, "quota_exceeded", quotaMessage(error));
    return;
  }
  if (error instanceof AlreadySubscribedError) {
    sendError(
      res,
      409,
      "already_subscribed",
      "You already have a Pro subscription, so there is nothing to pay.",
    );
    return;
  }
  if (error instanceof PaymentsNotSetUpError) {
    sendError(
      res,
      503,
      "payments_not_set_up",
      "Payments are not set up on this server, so upgrading is not possible.",
    );
    return;
  }
  if (error instanceof PaymentsUnavailableError) {
    console.error("Stripe can't be reached:", error.message);
    sendError(
      res,
      503,
      "payments_unavailable",
      "Stripe can't be reached, so there is no payment page. Please try again shortly.",
    );
    return;
  }
  if (error instanceof InvalidSignatureError) {
    sendError(
      res,
      400,
      "invalid_signature",
      "The signature is missing, wrong or too old, so this message was not accepted.",
    );
    return;
  }
  if (error instanceof WebhooksNotSetUpError) {
    sendError(
      res,
      503,
      "webhooks_not_set_up",
      "Messages from Stripe are not set up on this server. Please send this one again later.",
    );
    return;
  }
  if (error instanceof DatabaseUnavailableError) {
    console.error("The database can't be reached:", error.message);
    sendDatabaseUnavailable(res);
    return;
  }

  console.error("Unexpected error:", error);
  sendError(res, 500, "internal_error", "Something went wrong on our side.");
};
