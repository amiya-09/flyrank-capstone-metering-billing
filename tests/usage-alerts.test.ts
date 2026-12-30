import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresAlerts } from "../src/data/postgres-alerts.js";
import { PostgresUsage } from "../src/data/postgres-usage.js";
import { DatabaseUnavailableError, QuotaExceededError } from "../src/logic/errors.js";
import { calendarMonth } from "../src/logic/periods.js";
import { PLANS } from "../src/logic/plans.js";
import { PRICES } from "../src/logic/prices.js";
import { findAlerts, processNextAlert, type Email } from "../src/logic/usage-alerts.js";
import { recordUsage } from "../src/logic/usage.js";
import {
  addCustomer,
  addUsage,
  openPeriod,
  upgradeToPro,
  type TestCustomer,
} from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const NOW = new Date("2026-01-10T12:00:00Z");
const JANUARY = calendarMonth(NOW);
const NEXT_MONTH = new Date("2026-02-03T12:00:00Z");

const later = (ms: number, from = NOW) => new Date(from.getTime() + ms);

/** Remembers the emails instead of sending them. */
class FakeMailer {
  readonly sent: Email[] = [];
  down = false;

  async send(email: Email): Promise<void> {
    if (this.down) {
      throw new Error("connection refused");
    }
    this.sent.push(email);
  }
}

let database: TestDatabase;
let pool: Pool;
let alerts: PostgresAlerts;
let mailer: FakeMailer;
let customer: TestCustomer;
let periodId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterAll(() => database.drop());

beforeEach(async () => {
  await pool.query("DELETE FROM usage_alerts");
  alerts = new PostgresAlerts(pool);
  mailer = new FakeMailer();
  customer = await addCustomer(pool);
  periodId = await openPeriod(pool, customer.tenantId, "free", JANUARY);
});

/** Records one billable request with this many tokens. */
function generate({
  tokens = 0,
  key = randomUUID() as string,
  at = NOW,
  as = customer,
} = {}) {
  return recordUsage(
    new PostgresUsage(pool),
    {
      tenantId: as.tenantId,
      idempotencyKey: key,
      tokens: { inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    },
    at,
    PRICES,
  );
}

const use = (usage: { calls?: number; inputTokens?: number }) =>
  addUsage(pool, customer.tenantId, periodId, usage);

/** For example "calls 80", in the order they were saved. */
async function savedAlerts({ tenantId }: TestCustomer = customer): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT counted || ' ' || threshold AS alert FROM usage_alerts
     WHERE tenant_id = $1 ORDER BY created_at, counted`,
    [tenantId],
  );
  return rows.map((row) => row.alert);
}

async function onlyAlert() {
  const { rows } = await pool.query(
    "SELECT status, attempts, next_attempt_at, last_error, used, usage_limit FROM usage_alerts",
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

const work = (at = NOW) => processNextAlert(alerts, mailer, at);

describe("findAlerts", () => {
  const free = PLANS[0]!;

  it.each([
    [0, []],
    [799, []],
    [800, [80]],
    [999, [80]],
    [1_000, [100]],
    // Possible if I ever lower a limit
    [1_200, [100]],
  ])("with %i of 1,000 calls used, gives %j", (calls, thresholds) => {
    expect(findAlerts(free, { calls, tokens: 0 })).toEqual(
      thresholds.map((threshold) => ({ counted: "calls", threshold, used: calls, limit: 1_000 })),
    );
  });

  it.each([
    [79_999, []],
    [80_000, [80]],
    [99_999, [80]],
    [100_000, [100]],
  ])("with %i of 100,000 tokens used, gives %j", (tokens, thresholds) => {
    expect(findAlerts(free, { calls: 1, tokens })).toEqual(
      thresholds.map((threshold) => ({ counted: "tokens", threshold, used: tokens, limit: 100_000 })),
    );
  });

  it("looks at calls and tokens separately", () => {
    expect(findAlerts(free, { calls: 1_000, tokens: 85_000 })).toMatchObject([
      { counted: "calls", threshold: 100 },
      { counted: "tokens", threshold: 80 },
    ]);
  });

  it("rounds nothing, also when 80% is not a whole number", () => {
    const plan = { ...free, callLimit: 7 }; // 80% is 5.6

    expect(findAlerts(plan, { calls: 5, tokens: 0 })).toEqual([]);
    expect(findAlerts(plan, { calls: 6, tokens: 0 })).toMatchObject([{ threshold: 80 }]);
  });
});

describe("a billable request", () => {
  it("saves an alert at exactly 80% and at exactly 100%, and nothing in between", async () => {
    await use({ calls: 798 });
    await generate();
    expect(await savedAlerts()).toEqual([]);

    await generate({ at: later(1) });
    expect(await savedAlerts()).toEqual(["calls 80"]);

    await generate({ at: later(2) });
    await use({ calls: 198 });
    expect(await savedAlerts()).toEqual(["calls 80"]);

    await generate({ at: later(3) });
    expect(await savedAlerts()).toEqual(["calls 80", "calls 100"]);
  });

  it("counts its own tokens", async () => {
    await use({ inputTokens: 79_000 });

    await generate({ tokens: 1_000 });

    expect(await savedAlerts()).toEqual(["tokens 80"]);
    expect(await onlyAlert()).toMatchObject({ used: 80_000, usage_limit: 100_000 });
  });

  it("saves only the 100% alert when it jumps over 80%", async () => {
    await use({ inputTokens: 70_000 });
    await generate({ tokens: 30_000 });

    // It has no tokens, so it still fits.
    await generate({ tokens: 0, at: later(1) });

    expect(await savedAlerts()).toEqual(["tokens 100"]);
  });

  it("saves no second alert when it is retried", async () => {
    await use({ calls: 799 });

    await generate({ key: "order-1" });
    await generate({ key: "order-1" });

    expect(await savedAlerts()).toEqual(["calls 80"]);
  });

  it("saves one alert when 20 requests go over 80% at the same moment", async () => {
    await use({ calls: 790 });

    await Promise.all(Array.from({ length: 20 }, () => generate()));

    expect(await savedAlerts()).toEqual(["calls 80"]);
  });

  it("saves no alert when it is refused", async () => {
    await use({ inputTokens: 70_000 });

    await expect(generate({ tokens: 40_000 })).rejects.toThrow(QuotaExceededError);

    expect(await savedAlerts()).toEqual([]);
  });

  it("saves the alert of a customer who was over 80% before there were alerts", async () => {
    await use({ calls: 850 });

    await generate();

    expect(await savedAlerts()).toEqual(["calls 80"]);
  });

  it("doesn't count the usage of anyone else", async () => {
    const other = await addCustomer(pool);
    await use({ calls: 900 });

    await generate({ as: other });

    expect(await savedAlerts(other)).toEqual([]);
  });

  it("starts fresh in a new month", async () => {
    await use({ calls: 799 });
    await generate();
    await generate({ at: NEXT_MONTH, tokens: 80_000 });
    await generate({ at: later(1, NEXT_MONTH) });

    expect(await savedAlerts()).toEqual(["calls 80", "tokens 80"]);
  });

  it("starts fresh, and with the limits of Pro, after an upgrade", async () => {
    await use({ calls: 799 });
    await generate();
    periodId = await upgradeToPro(pool, customer.tenantId, JANUARY);
    await use({ calls: 7_998 });

    await generate({ at: later(1) });
    expect(await savedAlerts()).toEqual(["calls 80"]);

    await generate({ at: later(2) });
    expect(await savedAlerts()).toEqual(["calls 80", "calls 80"]);
  });

  it("isn't recorded if its alert can't be saved, so the two can never disagree", async () => {
    await use({ calls: 799 });
    await pool.query("ALTER TABLE usage_alerts ADD CONSTRAINT broken CHECK (false) NOT VALID");
    try {
      await expect(generate({ key: "order-1" })).rejects.toThrow("broken");
    } finally {
      await pool.query("ALTER TABLE usage_alerts DROP CONSTRAINT broken");
    }

    expect(await generate({ key: "order-1" })).toMatchObject({ replayed: false });
    expect(await savedAlerts()).toEqual(["calls 80"]);
  });
});

describe("the worker", () => {
  beforeEach(async () => {
    await use({ calls: 799 });
    await generate();
  });

  it("sends the alert to the customer's address, once", async () => {
    expect(await work()).toMatchObject({ result: "sent" });
    expect(await work()).toBeUndefined();

    expect(mailer.sent).toEqual([
      {
        id: expect.any(String),
        to: customer.email,
        subject: "You have used at least 80% of your API calls",
        text: expect.stringContaining("You have used 800 of 1,000 API calls on the Free plan."),
      },
    ]);
    expect(await onlyAlert()).toMatchObject({ status: "sent", attempts: 1, last_error: null });
  });

  it("sends the one that was saved first, first", async () => {
    await use({ calls: 199 });
    await generate({ at: later(SECOND) });

    await work(later(MINUTE));
    await work(later(MINUTE));

    expect(mailer.sent.map(({ subject }) => subject)).toEqual([
      "You have used at least 80% of your API calls",
      "You have used all your API calls",
    ]);
  });

  it("tries again when the mail server is down, with the same ID", async () => {
    mailer.down = true;
    expect(await work()).toMatchObject({ result: "retry", tries: 1, alert: false });
    expect(await onlyAlert()).toMatchObject({
      status: "pending",
      attempts: 1,
      last_error: "connection refused",
      next_attempt_at: later(10 * SECOND),
    });

    mailer.down = false;
    expect(await work(later(9 * SECOND))).toBeUndefined();
    expect(await work(later(10 * SECOND))).toMatchObject({ result: "sent" });
    expect(mailer.sent).toHaveLength(1);
    expect(await onlyAlert()).toMatchObject({ status: "sent", attempts: 2, last_error: null });
  });

  it("alerts me at try 5, goes on for 3 days, then alerts me again and gives up", async () => {
    mailer.down = true;
    const outcomes = [];
    let at = NOW;
    for (;;) {
      const outcome = (await work(at))!;
      outcomes.push(outcome);
      if (outcome.result !== "retry") {
        break;
      }
      at = outcome.nextTryAt;
    }

    expect(outcomes.flatMap((outcome, index) => ("alert" in outcome && outcome.alert ? [index + 1] : [])))
      .toEqual([5, outcomes.length]);
    expect(outcomes.at(-1)).toMatchObject({ result: "failed", error: "connection refused" });
    expect(at.getTime() - NOW.getTime()).toBeGreaterThanOrEqual(3 * DAY);
    expect(await onlyAlert()).toMatchObject({ status: "failed", attempts: outcomes.length });
    expect(await work(later(DAY, at))).toBeUndefined();
  });

  it("doesn't let one address that never works hold up the others", async () => {
    mailer.down = true;
    await work();
    mailer.down = false;
    const other = await addCustomer(pool);
    await generate({ as: other, tokens: 90_000 });

    expect(await work()).toMatchObject({ result: "sent" });
    expect(mailer.sent).toMatchObject([{ to: other.email }]);
  });

  it("skips an alert when the month is over", async () => {
    expect(await work(JANUARY.endsAt)).toMatchObject({ result: "skipped" });

    expect(mailer.sent).toEqual([]);
    expect(await onlyAlert()).toMatchObject({ status: "skipped" });
    expect(await work(JANUARY.endsAt)).toBeUndefined();
  });

  it("skips an alert about Free when the customer is on Pro by then", async () => {
    await upgradeToPro(pool, customer.tenantId, JANUARY);

    expect(await work()).toMatchObject({ result: "skipped" });
    expect(mailer.sent).toEqual([]);
  });

  it("still sends an alert for a Pro period that waits for its renewal", async () => {
    await pool.query("DELETE FROM usage_alerts");
    periodId = await upgradeToPro(pool, customer.tenantId, JANUARY);
    await use({ calls: 9_999 });
    await generate({ at: later(HOUR, JANUARY.endsAt) });

    expect(await work(later(HOUR, JANUARY.endsAt))).toMatchObject({ result: "sent" });
    expect(mailer.sent[0]!.text).toContain("Your limit resets once your renewal is confirmed.");
  });

  it("says so when the database is away, and counts no try", async () => {
    const gone = await createTestDatabase();
    await gone.drop();

    await expect(processNextAlert(new PostgresAlerts(gone.pool), mailer, NOW)).rejects.toThrow(
      DatabaseUnavailableError,
    );
  });

  it("sends the email again if the database went away before I could save that it was sent", async () => {
    const cutOff = {
      async send(email: Email) {
        await mailer.send(email);
        await pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database() AND state = 'idle in transaction'`,
        );
      },
    };
    await expect(processNextAlert(alerts, cutOff, NOW)).rejects.toThrow(DatabaseUnavailableError);
    expect(await onlyAlert()).toMatchObject({ status: "pending", attempts: 0 });

    expect(await work()).toMatchObject({ result: "sent" });

    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[0]!.id).toBe(mailer.sent[1]!.id);
  });
});

describe("while an email is on its way", () => {
  /** Takes the email, but answers only when the test says so. */
  function slowMailer() {
    let take = () => {};
    let answer = () => {};
    const taken = new Promise<void>((resolve) => (take = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    return {
      taken,
      answer,
      async send(email: Email) {
        take();
        await answered;
        await mailer.send(email);
      },
    };
  }

  it("a second copy of the app sends the next one, and not the same one", async () => {
    await use({ calls: 799 });
    await generate();
    const slow = slowMailer();
    const first = processNextAlert(alerts, slow, NOW);
    await slow.taken;

    expect(await work()).toBeUndefined();
    const other = await addCustomer(pool);
    await generate({ as: other, tokens: 90_000 });
    expect(await work()).toMatchObject({ result: "sent" });

    slow.answer();
    expect(await first).toMatchObject({ result: "sent" });
    expect(mailer.sent.map(({ to }) => to)).toEqual([other.email, customer.email]);
  });

  it("the customer's requests don't wait for it", async () => {
    await use({ calls: 799 });
    await generate();
    const slow = slowMailer();
    const first = processNextAlert(alerts, slow, NOW);
    await slow.taken;

    // This one would like to save the same alert.
    expect(await generate()).toMatchObject({ replayed: false });

    slow.answer();
    await first;
  });
});
