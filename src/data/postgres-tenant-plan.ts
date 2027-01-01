import type { PoolClient } from "pg";
import type { RunningSubscription, TenantPlan } from "../logic/subscription-sync.js";
import type { SubscriptionStatus } from "../logic/usage.js";
import { lockTenant, PostgresPeriods } from "./postgres-periods.js";
import { runQuery } from "./query.js";

// Any fixed number works, as long as nothing else in this database locks the same one.
const STRIPE_LOCK = 72_002;

/**
 * Everything that copies an answer from Stripe needs this lock first. Otherwise a slow copy of the
 * app could save an old answer over a newer one. Returns false if someone else has it. It is
 * released when the transaction ends.
 */
export async function lockStripeWork(client: PoolClient): Promise<boolean> {
  const [lock] = await runQuery<{ mine: boolean }>(
    client,
    "SELECT pg_try_advisory_xact_lock($1) AS mine",
    [STRIPE_LOCK],
  );
  return lock!.mine;
}

/** Billable requests of this tenant wait from here until the transaction ends. */
export async function lockTenantPlan(client: PoolClient, tenantId: string): Promise<TenantPlan> {
  await lockTenant(client, tenantId);
  return new PostgresTenantPlan(client, tenantId);
}

class PostgresTenantPlan extends PostgresPeriods implements TenantPlan {
  async findSubscription() {
    const [row] = await runQuery<{
      id: string | null;
      status: SubscriptionStatus;
      startsAt: Date;
      endsAt: Date;
    }>(
      this.client,
      `SELECT stripe_subscription_id AS id, status, current_period_start AS "startsAt",
         current_period_end AS "endsAt"
       FROM subscriptions WHERE tenant_id = $1`,
      [this.tenantId],
    );
    const { id, status, startsAt, endsAt } = row!;
    return id === null ? undefined : { id, status, period: { startsAt, endsAt } };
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
