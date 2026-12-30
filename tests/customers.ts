import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { generateApiKey, hashApiKey } from "../src/logic/api-keys.js";
import type { Period } from "../src/logic/periods.js";
import { PLANS, type PlanId } from "../src/logic/plans.js";
import { PRICES, type Prices } from "../src/logic/prices.js";
import type { SubscriptionStatus, TokenCounts } from "../src/logic/usage.js";

export interface TestCustomer {
  tenantId: string;
  apiKey: string;
  email: string;
}

/** Adds a customer on the Free plan, with a working API key. */
export async function addCustomer(pool: Pool): Promise<TestCustomer> {
  for (const plan of PLANS) {
    await pool.query("INSERT INTO plans VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
      plan.id,
      plan.callLimit,
      plan.tokenLimit,
      plan.monthlyPriceMicros,
    ]);
  }
  const email = `${randomUUID()}@customer.example`;
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO tenants (name, email) VALUES ('Test customer', $1) RETURNING id",
    [email],
  );
  const tenantId = rows[0]!.id;
  const apiKey = generateApiKey();
  await pool.query("INSERT INTO api_keys (tenant_id, key_hash) VALUES ($1, $2)", [
    tenantId,
    hashApiKey(apiKey),
  ]);
  await pool.query(
    "INSERT INTO subscriptions (tenant_id, plan_id, status) VALUES ($1, 'free', 'active')",
    [tenantId],
  );
  return { tenantId, apiKey, email };
}

/** Opens a usage period, and returns its ID. */
export async function openPeriod(
  pool: Pool,
  tenantId: string,
  planId: PlanId,
  { startsAt, endsAt }: Period,
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [tenantId, planId, startsAt, endsAt],
  );
  return rows[0]!.id;
}

/** Moves a Free customer to Pro, the way a message from Stripe does: a new period that starts at 0. */
export async function upgradeToPro(
  pool: Pool,
  tenantId: string,
  period: Period,
  status: SubscriptionStatus = "active",
): Promise<string> {
  await pool.query(
    `UPDATE subscriptions SET plan_id = 'pro', status = $2, stripe_subscription_id = $3,
       current_period_start = $4, current_period_end = $5 WHERE tenant_id = $1`,
    [tenantId, status, `sub_${tenantId}`, period.startsAt, period.endsAt],
  );
  await pool.query(
    "UPDATE usage_periods SET closed_at = now() WHERE tenant_id = $1 AND closed_at IS NULL",
    [tenantId],
  );
  return openPeriod(pool, tenantId, "pro", period);
}

/** Saves usage directly, without going through the limit check. The first call carries the tokens. */
export async function addUsage(
  pool: Pool,
  tenantId: string,
  periodId: string,
  { calls = 1, ...tokens }: { calls?: number } & Partial<TokenCounts>,
  prices: Prices = PRICES,
): Promise<void> {
  await pool.query(
    `INSERT INTO usage_events (tenant_id, period_id, idempotency_key, request_hash, response,
       input_tokens, cached_input_tokens, output_tokens, reasoning_tokens,
       call_price_micros, input_price_micros, cached_input_price_micros, output_price_micros)
     SELECT $1, $2, 'earlier-' || gen_random_uuid(), repeat('0', 64), '{}',
       CASE n WHEN 1 THEN $4::int ELSE 0 END,
       CASE n WHEN 1 THEN $5::int ELSE 0 END,
       CASE n WHEN 1 THEN $6::int ELSE 0 END,
       CASE n WHEN 1 THEN $7::int ELSE 0 END,
       $8, $9, $10, $11
     FROM generate_series(1, $3::int) AS n`,
    [
      tenantId,
      periodId,
      calls,
      tokens.inputTokens ?? 0,
      tokens.cachedInputTokens ?? 0,
      tokens.outputTokens ?? 0,
      tokens.reasoningTokens ?? 0,
      prices.callPriceMicros,
      prices.inputPriceMicros,
      prices.cachedInputPriceMicros,
      prices.outputPriceMicros,
    ],
  );
}
