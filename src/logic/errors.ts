/** The database gave no answer. Nothing is wrong with the request, so it is safe to send it again. */
export class DatabaseUnavailableError extends Error {
  override name = "DatabaseUnavailableError";
}
