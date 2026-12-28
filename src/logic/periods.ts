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
export function isOver(period: OpenPeriod, now: Date): boolean {
  return period.planId === "free" && now >= period.endsAt;
}
