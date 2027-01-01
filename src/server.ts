import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { migrate } from "./data/migrate.js";
import { createPool } from "./data/pool.js";
import { PostgresAlerts } from "./data/postgres-alerts.js";
import { PostgresStripeChecks } from "./data/postgres-stripe-checks.js";
import { PostgresStripeEvents } from "./data/postgres-stripe-events.js";
import { SmtpMailer } from "./data/smtp-mailer.js";
import { StripePayments } from "./data/stripe-payments.js";
import { StripeWebhooks } from "./data/stripe-webhooks.js";
import type { Webhooks } from "./http/routes/webhooks.js";
import { doNextStripeWork } from "./logic/stripe-checks.js";
import { processNextAlert } from "./logic/usage-alerts.js";
import { reportAlert, reportStripeWork } from "./worker-log.js";
import { Worker } from "./worker.js";

/** How often a worker looks for something to do. A new message from Stripe wakes it at once. */
const WORKER_BREAK_MS = 5_000;

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl);

for (const name of await migrate(pool)) {
  console.log(`Ran migration ${name}`);
}

const { stripeSecretKey, stripeWebhookSecret, publicUrl, smtpUrl, mailFrom } = config;
const payments =
  stripeSecretKey === undefined
    ? undefined
    : new StripePayments(stripeSecretKey, `${publicUrl}/checkout/success`);
if (!payments) {
  console.log("STRIPE_SECRET_KEY is not set, so nobody can upgrade to Pro. See .env.example.");
}

const workers: { stop(): Promise<void> }[] = [];
let webhooks: Webhooks | undefined;
if (payments) {
  const events = new PostgresStripeEvents(pool);
  const checks = new PostgresStripeChecks(pool);
  const worker = new Worker({
    lookingFor: "messages from Stripe and nightly checks",
    handleNext: () => doNextStripeWork(events, checks, payments, new Date()),
    report: reportStripeWork,
    breakMs: WORKER_BREAK_MS,
  });
  workers.push(worker);
  // Without the secret I can't trust a message. The nightly check still works, because it asks Stripe.
  if (stripeWebhookSecret !== undefined) {
    webhooks = { reader: new StripeWebhooks(stripeWebhookSecret), wakeWorker: () => worker.wake() };
  } else {
    console.log(
      "STRIPE_WEBHOOK_SECRET is not set, so a customer who pays stays on Free until the nightly check. See .env.example.",
    );
  }
}

if (smtpUrl !== undefined) {
  const alerts = new PostgresAlerts(pool);
  const mailer = new SmtpMailer(smtpUrl, mailFrom);
  workers.push(
    new Worker({
      lookingFor: "usage alerts",
      handleNext: () => processNextAlert(alerts, mailer, new Date()),
      report: reportAlert,
      breakMs: WORKER_BREAK_MS,
    }),
  );
} else {
  console.log("SMTP_URL is not set, so usage alerts are not sent. See .env.example.");
}

const server = buildApp(pool, payments, webhooks).listen(config.port, (error) => {
  if (error) {
    throw error;
  }
  console.log(`Listening on port ${config.port}`);
});

// Docker sends SIGTERM to stop the app. Finish the open requests and what the workers are doing
// first, then close the database.
function shutDown(): void {
  console.log("Shutting down");
  server.close(async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
    await pool.end();
  });
}
process.once("SIGTERM", shutDown);
process.once("SIGINT", shutDown);
