import type { Pool } from "pg";
import type { Failure } from "../logic/retries.js";
import type { CheckedCustomer, StripeCheckJob, StripeCheckQueue } from "../logic/stripe-checks.js";
import { lockStripeWork, lockTenantPlan } from "./postgres-tenant-plan.js";
import { runQuery } from "./query.js";
import { inTransaction } from "./transaction.js";

export class PostgresStripeChecks implements StripeCheckQueue {
  constructor(private readonly pool: Pool) {}

  withNextCheck<Result>(now: Date, work: (job: StripeCheckJob) => Promise<Result>) {
    return inTransaction(this.pool, async (client) => {
      if (!(await lockStripeWork(client))) {
        return undefined;
      }

      const [next] = await runQuery<CheckedCustomer & { failures: number }>(
        client,
        `SELECT id AS "tenantId", name, stripe_customer_id AS "stripeId",
           stripe_check_failures AS failures
         FROM tenants WHERE stripe_customer_id IS NOT NULL AND next_stripe_check_at <= $1
         ORDER BY next_stripe_check_at LIMIT 1`,
        [now],
      );
      if (!next) {
        return undefined;
      }

      const { failures, ...customer } = next;
      return work({
        customer,
        failures,
        lockTenant: () => lockTenantPlan(client, customer.tenantId),
        async hasWaitingMessage() {
          const rows = await runQuery(
            client,
            "SELECT 1 FROM stripe_events WHERE status = 'pending' AND stripe_customer_id = $1 LIMIT 1",
            [customer.stripeId],
          );
          return rows.length > 0;
        },
        async finish(nextCheckAt) {
          await runQuery(
            client,
            `UPDATE tenants SET next_stripe_check_at = $2, stripe_check_failures = 0,
               stripe_check_error = NULL
             WHERE id = $1`,
            [customer.tenantId, nextCheckAt],
          );
        },
      });
    });
  }

  async saveFailure(
    tenantId: string,
    { tries, error }: Failure,
    nextCheckAt: Date,
    now: Date,
  ): Promise<void> {
    // Another copy of the app may have finished this check in the meantime. Then it is no longer due.
    await runQuery(
      this.pool,
      `UPDATE tenants SET next_stripe_check_at = $2, stripe_check_failures = $3,
         stripe_check_error = $4
       WHERE id = $1 AND next_stripe_check_at <= $5`,
      [tenantId, nextCheckAt, tries, error, now],
    );
  }
}
