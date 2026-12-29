import express, { type Express } from "express";
import type { Pool } from "pg";
import { PostgresApiKeys } from "./data/postgres-api-keys.js";
import { PostgresDatabase } from "./data/postgres-database.js";
import { PostgresUsage } from "./data/postgres-usage.js";
import { requireApiKey } from "./http/api-key.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { generateRoutes } from "./http/routes/generate.js";
import { healthRoutes } from "./http/routes/health.js";
import { usageRoutes } from "./http/routes/usage.js";

/** Connects the layers. This is the only place that knows which database the app uses. */
export function buildApp(pool: Pool): Express {
  const app = express();
  app.disable("x-powered-by");

  // Open to everyone
  app.use(healthRoutes(new PostgresDatabase(pool)));

  // Everything below needs an API key, so a new address is locked unless I move it above this line.
  app.use(requireApiKey(new PostgresApiKeys(pool)));
  app.use(express.json());
  const usage = new PostgresUsage(pool);
  app.use(generateRoutes(usage));
  app.use(usageRoutes(usage));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
