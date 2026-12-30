import type { Pool } from "pg";
import type { AlertJob, AlertQueue, UsageAlert } from "../logic/usage-alerts.js";
import { runQuery } from "./query.js";
import { inTransaction } from "./transaction.js";

type NextAlert = UsageAlert & Pick<AlertJob, "failures" | "periodClosed">;

export class PostgresAlerts implements AlertQueue {
  constructor(private readonly pool: Pool) {}

  withNextAlert<Result>(now: Date, work: (job: AlertJob) => Promise<Result>) {
    return inTransaction(this.pool, async (client) => {
      // Locks only the alert, so the customer's requests go on. Another copy of the app skips it.
      const [next] = await runQuery<NextAlert>(
        client,
        `SELECT alert.id, alert.counted, alert.threshold, alert.used, alert.usage_limit AS "limit",
           alert.attempts AS failures, tenant.name AS "customerName", tenant.email,
           period.plan_id AS "planId", period.ends_at AS "periodEndsAt",
           period.closed_at IS NOT NULL AS "periodClosed"
         FROM usage_alerts AS alert
         JOIN tenants AS tenant ON tenant.id = alert.tenant_id
         JOIN usage_periods AS period ON period.id = alert.period_id
         WHERE alert.status = 'pending' AND alert.next_attempt_at <= $1
         ORDER BY alert.next_attempt_at LIMIT 1
         FOR UPDATE OF alert SKIP LOCKED`,
        [now],
      );
      if (!next) {
        return undefined;
      }

      const { failures, periodClosed, ...usageAlert } = next;
      const save = async (status: string, tries: number, error?: string, nextTryAt?: Date) => {
        await runQuery(
          client,
          `UPDATE usage_alerts SET status = $2, attempts = $3, last_error = $4,
             next_attempt_at = coalesce($5, next_attempt_at)
           WHERE id = $1`,
          [usageAlert.id, status, tries, error ?? null, nextTryAt ?? null],
        );
      };
      return work({
        usageAlert,
        failures,
        periodClosed,
        markSent: () => save("sent", failures + 1),
        skip: () => save("skipped", failures),
        saveFailure: (step) =>
          step.result === "retry"
            ? save("pending", step.tries, step.error, step.nextTryAt)
            : save("failed", step.tries, step.error),
      });
    });
  }
}
