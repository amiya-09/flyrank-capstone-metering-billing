import type { Pool } from "pg";
import type { BillingCustomer, BillingStore } from "../logic/checkout.js";
import type { Plan, PlanId } from "../logic/plans.js";
import { findPlan } from "./postgres-plans.js";
import { runQuery } from "./query.js";

export class PostgresBilling implements BillingStore {
  constructor(private readonly pool: Pool) {}

  async findCustomer(tenantId: string): Promise<BillingCustomer> {
    const rows = await runQuery<BillingCustomer & { stripeCustomerId: string | null }>(
      this.pool,
      `SELECT id, name, plan_id AS "planId", stripe_customer_id AS "stripeCustomerId"
       FROM tenants JOIN subscriptions ON tenant_id = id WHERE id = $1`,
      [tenantId],
    );
    const customer = rows[0]!;
    return { ...customer, stripeCustomerId: customer.stripeCustomerId ?? undefined };
  }

  async saveStripeCustomerId(tenantId: string, stripeCustomerId: string): Promise<string> {
    // One statement, so a second request waits for the first and then keeps the ID it finds.
    const rows = await runQuery<{ kept: string }>(
      this.pool,
      `UPDATE tenants SET stripe_customer_id = coalesce(stripe_customer_id, $2)
       WHERE id = $1 RETURNING stripe_customer_id AS kept`,
      [tenantId, stripeCustomerId],
    );
    return rows[0]!.kept;
  }

  findPlan(id: PlanId): Promise<Plan> {
    return findPlan(this.pool, id);
  }
}
