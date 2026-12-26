import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import { DatabaseUnavailableError } from "../logic/errors.js";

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

  if (error instanceof DatabaseUnavailableError) {
    console.error("The database can't be reached:", error.message);
    sendDatabaseUnavailable(res);
    return;
  }

  console.error("Unexpected error:", error);
  sendError(res, 500, "internal_error", "Something went wrong on our side.");
};
