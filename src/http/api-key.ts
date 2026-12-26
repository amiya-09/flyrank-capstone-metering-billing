import type { RequestHandler, Response } from "express";
import { findTenantId, type ApiKeyStore } from "../logic/api-keys.js";
import { sendError } from "./errors.js";

/** Lets a request through only with a working API key, and remembers whose key it is. */
export function requireApiKey(store: ApiKeyStore): RequestHandler {
  return async (req, res, next) => {
    const apiKey = /^Bearer +(\S+)$/i.exec(req.get("Authorization") ?? "")?.[1];
    const tenantId = apiKey && (await findTenantId(store, apiKey));

    if (!tenantId) {
      // One answer for every case, so nobody can learn whether a key ever existed.
      res.set("WWW-Authenticate", "Bearer");
      sendError(
        res,
        401,
        "invalid_api_key",
        "The API key is missing, wrong or cancelled. Send it in this header: Authorization: Bearer <api key>",
      );
      return;
    }

    res.locals.tenantId = tenantId;
    next();
  };
}

/** The tenant that sent this request. It comes only from the API key, never from the request itself. */
export function tenantIdOf(res: Response): string {
  const { tenantId } = res.locals;
  if (typeof tenantId !== "string") {
    throw new Error("This address has no API key check in front of it.");
  }
  return tenantId;
}
