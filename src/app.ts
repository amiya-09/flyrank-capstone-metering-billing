import express, { type Express } from "express";
import type { Pool } from "pg";
import { PostgresApiKeys } from "./data/postgres-api-keys.js";
import { PostgresBilling } from "./data/postgres-billing.js";
import { PostgresDatabase } from "./data/postgres-database.js";
import { PostgresStripeEvents } from "./data/postgres-stripe-events.js";
import { PostgresUsage } from "./data/postgres-usage.js";
import { requireApiKey } from "./http/api-key.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { checkoutPages, checkoutRoutes } from "./http/routes/checkout.js";
import { generateRoutes } from "./http/routes/generate.js";
import { healthRoutes } from "./http/routes/health.js";
import { usageRoutes } from "./http/routes/usage.js";
import { webhookRoutes, type Webhooks } from "./http/routes/webhooks.js";
import type { Payments } from "./logic/checkout.js";

/**
 * Connects the layers. This is the only place that knows which database the app uses. Without
 * payments everything works except upgrading, and without webhooks nobody's plan changes.
 */
export function buildApp(pool: Pool, payments?: Payments, webhooks?: Webhooks): Express {
  const app = express();
  app.disable("x-powered-by");

  // Open to everyone
  app.use(healthRoutes(new PostgresDatabase(pool)));
  app.use(checkoutPages());

  // Stripe has no API key. It signs its messages, and this route checks the signature itself.
  app.use(webhookRoutes(new PostgresStripeEvents(pool), webhooks));

  // Everything below needs an API key, so a new address is locked unless I move it above this line.
  app.use(requireApiKey(new PostgresApiKeys(pool)));
  app.use(express.json());
  const usage = new PostgresUsage(pool);
  app.use(generateRoutes(usage));
  app.use(usageRoutes(usage));
  app.use(checkoutRoutes(new PostgresBilling(pool), payments));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
