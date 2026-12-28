import type { Pool, PoolClient } from "pg";
import type { PricedUsage } from "../logic/cost.js";
import type { Usage } from "../logic/limits.js";
import type { ClosedPeriod, OpenPeriod, Period } from "../logic/periods.js";
import type { Plan, PlanId } from "../logic/plans.js";
import type {
  Answer,
  NewUsageEvent,
  SubscriptionStatus,
  TenantUsage,
  UsageStore,
} from "../logic/usage.js";
import { runQuery } from "./query.js";
import { inTransaction } from "./transaction.js";

export class PostgresUsage implements UsageStore {
  constructor(private readonly pool: Pool) {}

  withLockedTenant<Result>(
    tenantId: string,
    work: (usage: TenantUsage) => Promise<Result>,
  ): Promise<Result> {
    return inTransaction(this.pool, async (client) => {
      // The lock is released when the transaction ends, even if the app crashes.
      await runQuery(client, "SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE", [tenantId]);
      return work(new PostgresTenantUsage(client, tenantId));
    });
  }
}

class PostgresTenantUsage implements TenantUsage {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
  ) {}

  async findEvent(idempotencyKey: string) {
    const rows = await runQuery<{ requestHash: string; answer: Answer }>(
      this.client,
      `SELECT request_hash AS "requestHash", response AS answer FROM usage_events
       WHERE tenant_id = $1 AND idempotency_key = $2`,
      [this.tenantId, idempotencyKey],
    );
    return rows[0];
  }

  async findSubscriptionStatus() {
    const rows = await runQuery<{ status: SubscriptionStatus }>(
      this.client,
      "SELECT status FROM subscriptions WHERE tenant_id = $1",
      [this.tenantId],
    );
    return rows[0]!.status;
  }

  async findPlan(id: PlanId) {
    const rows = await runQuery<Plan>(
      this.client,
      `SELECT id, call_limit AS "callLimit", token_limit AS "tokenLimit",
         monthly_price_micros AS "monthlyPriceMicros"
       FROM plans WHERE id = $1`,
      [id],
    );
    return rows[0]!;
  }

  async findOpenPeriod() {
    const rows = await runQuery<OpenPeriod>(
      this.client,
      `SELECT id, plan_id AS "planId", starts_at AS "startsAt", ends_at AS "endsAt"
       FROM usage_periods WHERE tenant_id = $1 AND closed_at IS NULL`,
      [this.tenantId],
    );
    return rows[0];
  }

  async openFreePeriod({ startsAt, endsAt }: Period) {
    const rows = await runQuery<OpenPeriod>(
      this.client,
      `INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at)
       VALUES ($1, 'free', $2, $3)
       RETURNING id, plan_id AS "planId", starts_at AS "startsAt", ends_at AS "endsAt"`,
      [this.tenantId, startsAt, endsAt],
    );
    return rows[0]!;
  }

  async closePeriod(id: string, closedAt: Date) {
    await runQuery(
      this.client,
      "UPDATE usage_periods SET closed_at = $3 WHERE tenant_id = $1 AND id = $2",
      [this.tenantId, id, closedAt],
    );
  }

  async usedIn(periodId: string): Promise<Usage> {
    // Added up as bigint, because four large counts together don't fit in an integer.
    // The driver returns the sum as text.
    const rows = await runQuery<{ calls: number; tokens: string }>(
      this.client,
      `SELECT count(*)::int AS calls,
         coalesce(sum(input_tokens::bigint + cached_input_tokens + output_tokens + reasoning_tokens), 0)
           AS tokens
       FROM usage_events WHERE tenant_id = $1 AND period_id = $2`,
      [this.tenantId, periodId],
    );
    return { calls: rows[0]!.calls, tokens: Number(rows[0]!.tokens) };
  }

  async findEarlierPeriods(limit: number) {
    return runQuery<ClosedPeriod>(
      this.client,
      `SELECT id, plan_id AS "planId", starts_at AS "startsAt", closed_at AS "endsAt"
       FROM usage_periods AS period
       WHERE tenant_id = $1 AND closed_at IS NOT NULL AND EXISTS (
         SELECT 1 FROM usage_events WHERE tenant_id = $1 AND period_id = period.id
       )
       ORDER BY closed_at DESC LIMIT $2`,
      [this.tenantId, limit],
    );
  }

  async pricedUsageIn(periodIds: string[]) {
    const rows = await runQuery<PricedUsageRow>(
      this.client,
      `SELECT period_id, count(*)::int AS calls,
         sum(input_tokens) AS input_tokens,
         sum(cached_input_tokens) AS cached_input_tokens,
         sum(output_tokens) AS output_tokens,
         sum(reasoning_tokens) AS reasoning_tokens,
         call_price_micros, input_price_micros, cached_input_price_micros, output_price_micros
       FROM usage_events WHERE tenant_id = $1 AND period_id = ANY($2)
       GROUP BY period_id,
         call_price_micros, input_price_micros, cached_input_price_micros, output_price_micros`,
      [this.tenantId, periodIds],
    );
    const usage = new Map<string, PricedUsage[]>();
    for (const row of rows) {
      usage.set(row.period_id, [...(usage.get(row.period_id) ?? []), toPricedUsage(row)]);
    }
    return usage;
  }

  async saveEvent({
    id,
    periodId,
    idempotencyKey,
    requestHash,
    tokens,
    prices,
    answer,
  }: NewUsageEvent) {
    // PostgreSQL stores JSON in its own order. Sending back what it stored, and not what I gave it,
    // makes the first answer and every retry the same to the last character.
    const rows = await runQuery<{ answer: Answer }>(
      this.client,
      `INSERT INTO usage_events (id, tenant_id, period_id, idempotency_key, request_hash,
         input_tokens, cached_input_tokens, output_tokens, reasoning_tokens,
         call_price_micros, input_price_micros, cached_input_price_micros, output_price_micros,
         response)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING response AS answer`,
      [
        id,
        this.tenantId,
        periodId,
        idempotencyKey,
        requestHash,
        tokens.inputTokens,
        tokens.cachedInputTokens,
        tokens.outputTokens,
        tokens.reasoningTokens,
        prices.callPriceMicros,
        prices.inputPriceMicros,
        prices.cachedInputPriceMicros,
        prices.outputPriceMicros,
        answer,
      ],
    );
    return rows[0]!.answer;
  }
}

interface PricedUsageRow {
  period_id: string;
  calls: number;
  // PostgreSQL adds these up as bigint, and the driver returns a bigint as text.
  input_tokens: string;
  cached_input_tokens: string;
  output_tokens: string;
  reasoning_tokens: string;
  call_price_micros: number;
  input_price_micros: number;
  cached_input_price_micros: number;
  output_price_micros: number;
}

function toPricedUsage(row: PricedUsageRow): PricedUsage {
  return {
    calls: row.calls,
    inputTokens: Number(row.input_tokens),
    cachedInputTokens: Number(row.cached_input_tokens),
    outputTokens: Number(row.output_tokens),
    reasoningTokens: Number(row.reasoning_tokens),
    prices: {
      callPriceMicros: row.call_price_micros,
      inputPriceMicros: row.input_price_micros,
      cachedInputPriceMicros: row.cached_input_price_micros,
      outputPriceMicros: row.output_price_micros,
    },
  };
}
