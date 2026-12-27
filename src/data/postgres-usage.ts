import type { Pool, PoolClient } from "pg";
import type { OpenPeriod, Period } from "../logic/periods.js";
import type { Answer, NewUsageEvent, TenantUsage, UsageStore } from "../logic/usage.js";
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
    const rows = await runQuery<{ id: string }>(
      this.client,
      `INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at)
       VALUES ($1, 'free', $2, $3) RETURNING id`,
      [this.tenantId, startsAt, endsAt],
    );
    return rows[0]!.id;
  }

  async closePeriod(id: string, closedAt: Date) {
    await runQuery(
      this.client,
      "UPDATE usage_periods SET closed_at = $3 WHERE tenant_id = $1 AND id = $2",
      [this.tenantId, id, closedAt],
    );
  }

  async saveEvent({ id, periodId, idempotencyKey, requestHash, tokens, answer }: NewUsageEvent) {
    // PostgreSQL stores JSON in its own order. Sending back what it stored, and not what I gave it,
    // makes the first answer and every retry the same to the last character.
    const rows = await runQuery<{ answer: Answer }>(
      this.client,
      `INSERT INTO usage_events (id, tenant_id, period_id, idempotency_key, request_hash,
         input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, response)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING response AS answer`,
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
        answer,
      ],
    );
    return rows[0]!.answer;
  }
}
