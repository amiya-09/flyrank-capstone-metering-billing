/** The database gave no answer. Nothing is wrong with the request, so it is safe to send it again. */
export class DatabaseUnavailableError extends Error {
  override name = "DatabaseUnavailableError";
}

/** The key belongs to another request. That is a mistake by the caller and not a retry. */
export class IdempotencyKeyReusedError extends Error {
  override name = "IdempotencyKeyReusedError";
}
