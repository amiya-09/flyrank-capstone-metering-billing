import express, { type Express } from "express";
import type { Pool } from "pg";
import { PostgresDatabase } from "./data/postgres-database.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { healthRoutes } from "./http/routes/health.js";

/** Connects the layers. This is the only place that knows which database the app uses. */
export function buildApp(pool: Pool): Express {
  const app = express();
  app.disable("x-powered-by");

  app.use(express.json());
  app.use(healthRoutes(new PostgresDatabase(pool)));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
