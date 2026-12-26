import { Router } from "express";
import { isHealthy, type Database } from "../../logic/health.js";
import { sendError } from "../errors.js";

export function healthRoutes(database: Database): Router {
  const router = Router();

  router.get("/health", async (_req, res) => {
    if (await isHealthy(database)) {
      res.json({ status: "ok" });
      return;
    }
    sendError(
      res,
      503,
      "database_unavailable",
      "The database can't be reached. Please try again shortly.",
    );
  });

  return router;
}
