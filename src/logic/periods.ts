import type { PlanId } from "./plans.js";

/** The stretch of time that one allowance covers. */
export interface Period {
  startsAt: Date;
  endsAt: Date;
}

export interface OpenPeriod extends Period {
  id: string;
  planId: PlanId;
}

/** A period that has ended. After a change of plan, its end is the moment of the change. */
export interface ClosedPeriod extends Period {
  id: string;
  planId: PlanId;
}

/** The usage periods of one locked tenant. */
export interface PeriodStore {
  findOpenPeriod(): Promise<OpenPeriod | undefined>;
  /**
   * Opens a period that starts at 0. If this tenant already had one with this plan and start, it
   * is opened again with the usage it had, so nobody gets the same allowance twice.
   */
  openPeriod(planId: PlanId, period: Period): Promise<OpenPeriod>;
  closePeriod(id: string, closedAt: Date): Promise<void>;
}

/** The calendar month in UTC. The end belongs to the next month. */
export function calendarMonth(now: Date): Period {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    startsAt: new Date(Date.UTC(year, month, 1)),
    // Month 12 is January of the next year.
    endsAt: new Date(Date.UTC(year, month + 1, 1)),
  };
}

/** A Free period ends with the month. A Pro period stays open until Stripe confirms the renewal. */
export function isOver(period: Pick<OpenPeriod, "planId" | "endsAt">, now: Date): boolean {
  return period.planId === "free" && now >= period.endsAt;
}
