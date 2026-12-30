import type { PoolClient } from "pg";
import type { OpenPeriod, Period, PeriodStore } from "../logic/periods.js";
import type { PlanId } from "../logic/plans.js";
import { runQuery } from "./query.js";

/** Anyone else who wants to lock this tenant waits until the transaction ends. */
export async function lockTenant(client: PoolClient, tenantId: string): Promise<void> {
  // The lock is released when the transaction ends, even if the app crashes.
  await runQuery(client, "SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE", [tenantId]);
}

/** The usage periods of a tenant that is already locked. */
export class PostgresPeriods implements PeriodStore {
  constructor(
    protected readonly client: PoolClient,
    protected readonly tenantId: string,
  ) {}

  async findOpenPeriod() {
    const rows = await runQuery<OpenPeriod>(
      this.client,
      `SELECT id, plan_id AS "planId", starts_at AS "startsAt", ends_at AS "endsAt"
       FROM usage_periods WHERE tenant_id = $1 AND closed_at IS NULL`,
      [this.tenantId],
    );
    return rows[0];
  }

  async openPeriod(planId: PlanId, { startsAt, endsAt }: Period) {
    const rows = await runQuery<OpenPeriod>(
      this.client,
      `INSERT INTO usage_periods (tenant_id, plan_id, starts_at, ends_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, plan_id, starts_at)
         DO UPDATE SET ends_at = excluded.ends_at, closed_at = NULL
       RETURNING id, plan_id AS "planId", starts_at AS "startsAt", ends_at AS "endsAt"`,
      [this.tenantId, planId, startsAt, endsAt],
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
}
