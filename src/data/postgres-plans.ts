import type { Pool, PoolClient } from "pg";
import type { Plan, PlanId } from "../logic/plans.js";
import { runQuery } from "./query.js";

export async function findPlan(database: Pool | PoolClient, id: PlanId): Promise<Plan> {
  const rows = await runQuery<Plan>(
    database,
    `SELECT id, call_limit AS "callLimit", token_limit AS "tokenLimit",
       monthly_price_micros AS "monthlyPriceMicros"
     FROM plans WHERE id = $1`,
    [id],
  );
  return rows[0]!;
}
