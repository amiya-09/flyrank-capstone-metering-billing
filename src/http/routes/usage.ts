import { Router } from "express";
import { reportUsage } from "../../logic/usage-report.js";
import type { UsageStore } from "../../logic/usage.js";
import { tenantIdOf } from "../api-key.js";

/** What a customer has used, what is left and what it costs. */
export function usageRoutes(store: UsageStore): Router {
  const router = Router();

  router.get("/usage", async (_req, res) => {
    res.json(await reportUsage(store, tenantIdOf(res), new Date()));
  });

  return router;
}
