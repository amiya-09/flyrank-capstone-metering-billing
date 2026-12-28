import { Router, type Request } from "express";
import { PRICES } from "../../logic/prices.js";
import { recordUsage, type TokenCounts, type UsageStore } from "../../logic/usage.js";
import { tenantIdOf } from "../api-key.js";
import { BadRequestError } from "../errors.js";

/** The database refuses longer keys too. */
const MAX_KEY_LENGTH = 255;

/** Far more than any plan allows, and still small enough for the integer columns. */
const MAX_TOKENS = 1_000_000_000;

/** The billable action. The AI is simulated, so the caller sends the token counts. */
export function generateRoutes(store: UsageStore): Router {
  const router = Router();

  router.post("/generate", async (req, res) => {
    const { answer, replayed } = await recordUsage(
      store,
      {
        tenantId: tenantIdOf(res),
        idempotencyKey: readIdempotencyKey(req),
        tokens: readTokenCounts(req.body),
      },
      new Date(),
      PRICES,
    );
    if (replayed) {
      res.set("Idempotent-Replayed", "true");
    }
    res.json(answer);
  });

  return router;
}

function readIdempotencyKey(req: Request): string {
  const key = req.get("Idempotency-Key")?.trim() ?? "";
  if (key.length < 1 || key.length > MAX_KEY_LENGTH) {
    throw new BadRequestError(
      "invalid_idempotency_key",
      `Send an Idempotency-Key header of 1 to ${MAX_KEY_LENGTH} characters. Use a new key for each new request, and the same key to retry one.`,
    );
  }
  return key;
}

/** Takes only the four counts, so anything else in the body is ignored. */
function readTokenCounts(body: unknown): TokenCounts {
  return {
    inputTokens: readCount(body, "inputTokens"),
    cachedInputTokens: readCount(body, "cachedInputTokens"),
    outputTokens: readCount(body, "outputTokens"),
    reasoningTokens: readCount(body, "reasoningTokens"),
  };
}

function readCount(body: unknown, name: keyof TokenCounts): number {
  // The body is undefined when it isn't sent as JSON.
  const count = (body as Partial<Record<string, unknown>> | undefined)?.[name];
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > MAX_TOKENS) {
    // A missing count is not taken as 0, because a misspelled name would then go unnoticed.
    throw new BadRequestError(
      "invalid_token_counts",
      `${name} must be a whole number from 0 to ${MAX_TOKENS.toLocaleString("en-US")}. All four counts are needed, even when one is 0.`,
    );
  }
  return count;
}
