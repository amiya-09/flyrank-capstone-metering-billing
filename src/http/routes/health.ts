import { Router } from "express";
import { isHealthy, type Database } from "../../logic/health.js";
import { sendDatabaseUnavailable } from "../errors.js";

export function healthRoutes(database: Database): Router {
  const router = Router();

  router.get("/health", async (_req, res) => {
    if (await isHealthy(database)) {
      res.json({ status: "ok" });
      return;
    }
    sendDatabaseUnavailable(res);
  });

  return router;
}
