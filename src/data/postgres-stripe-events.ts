import type { Pool, PoolClient } from "pg";
import type {
  StripeEvent,
  StripeEventInbox,
  StripeEventJob,
  StripeEventQueue,
} from "../logic/stripe-events.js";
import type { RunningSubscription, TenantPlan } from "../logic/subscription-sync.js";
import { lockTenant, PostgresPeriods } from "./postgres-periods.js";
import { runQuery } from "./query.js";
import { inTransaction } from "./transaction.js";

// Any fixed number works, as long as nothing else in this database locks the same one.
const WORKER_LOCK = 72_002;

export class PostgresStripeEvents implements StripeEventInbox, StripeEventQueue {
  constructor(private readonly pool: Pool) {}

  async save({ id, type, customerId }: StripeEvent, now: Date): Promise<boolean> {
    const rows = await runQuery(
      this.pool,
      `INSERT INTO stripe_events (id, type, stripe_customer_id, received_at, next_attempt_at)
       VALUES ($1, $2, $3, $4, $4) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [id, type, customerId, now],
    );
    return rows.length === 1;
  }

  withNextEvent<Result>(now: Date, work: (job: StripeEventJob) => Promise<Result>) {
    return inTransaction(this.pool, async (client) => {
      // If another copy of the app is working on a message, it will also take the next one.
      const [lock] = await runQuery<{ mine: boolean }>(
        client,
        "SELECT pg_try_advisory_xact_lock($1) AS mine",
        [WORKER_LOCK],
      );
      if (!lock!.mine) {
        return undefined;
      }

      const [next] = await runQuery<StripeEvent & { failures: number }>(
        client,
        `SELECT id, type, stripe_customer_id AS "customerId", attempts AS failures
         FROM stripe_events WHERE status = 'pending' AND next_attempt_at <= $1
         ORDER BY next_attempt_at LIMIT 1`,
        [now],
      );
      if (!next) {
        return undefined;
      }

      const { failures, ...event } = next;
      const result = await work({
        event,
        failures,
        findTenantId: () => findTenantId(client, event.customerId),
        async lockTenant(tenantId) {
          await lockTenant(client, tenantId);
          return new PostgresTenantPlan(client, tenantId);
        },
      });
      await runQuery(
        client,
        "UPDATE stripe_events SET status = 'done', attempts = attempts + 1, last_error = NULL WHERE id = $1",
        [event.id],
      );
      return result;
    });
  }

  async saveFailure(
    { id }: StripeEvent,
    { tries, error }: { tries: number; error: string },
    nextTryAt: Date | undefined,
  ): Promise<void> {
    // Another copy of the app may have finished this message in the meantime. Then it stays done.
    await runQuery(
      this.pool,
      `UPDATE stripe_events SET attempts = $2, last_error = $3,
         status = CASE WHEN $4::timestamptz IS NULL THEN 'failed' ELSE 'pending' END,
         next_attempt_at = coalesce($4, next_attempt_at)
       WHERE id = $1 AND status = 'pending'`,
      [id, tries, error, nextTryAt ?? null],
    );
  }
}

async function findTenantId(client: PoolClient, customerId: string): Promise<string | undefined> {
  const rows = await runQuery<{ id: string }>(
    client,
    "SELECT id FROM tenants WHERE stripe_customer_id = $1",
    [customerId],
  );
  return rows[0]?.id;
}

class PostgresTenantPlan extends PostgresPeriods implements TenantPlan {
  async findSubscriptionId() {
    const rows = await runQuery<{ id: string | null }>(
      this.client,
      "SELECT stripe_subscription_id AS id FROM subscriptions WHERE tenant_id = $1",
      [this.tenantId],
    );
    return rows[0]!.id ?? undefined;
  }

  async saveSubscription(subscription: RunningSubscription | undefined) {
    await runQuery(
      this.client,
      `UPDATE subscriptions SET plan_id = $2, status = $3, stripe_subscription_id = $4,
         current_period_start = $5, current_period_end = $6, updated_at = now()
       WHERE tenant_id = $1`,
      [
        this.tenantId,
        subscription ? "pro" : "free",
        subscription?.status ?? "active",
        subscription?.id ?? null,
        subscription?.period.startsAt ?? null,
        subscription?.period.endsAt ?? null,
      ],
    );
  }
}
