import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { migrate } from "./data/migrate.js";
import { createPool } from "./data/pool.js";
import { PostgresStripeEvents } from "./data/postgres-stripe-events.js";
import { StripePayments } from "./data/stripe-payments.js";
import { StripeWebhooks } from "./data/stripe-webhooks.js";
import type { Webhooks } from "./http/routes/webhooks.js";
import { processNextEvent } from "./logic/stripe-events.js";
import { Worker } from "./worker.js";

/** How often the worker looks for messages that must be tried again. A new one wakes it at once. */
const WORKER_BREAK_MS = 5_000;

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl);

for (const name of await migrate(pool)) {
  console.log(`Ran migration ${name}`);
}

const { stripeSecretKey, stripeWebhookSecret, publicUrl } = config;
const payments =
  stripeSecretKey === undefined
    ? undefined
    : new StripePayments(stripeSecretKey, `${publicUrl}/checkout/success`);
if (!payments) {
  console.log("STRIPE_SECRET_KEY is not set, so nobody can upgrade to Pro. See .env.example.");
}

// The worker needs both: the secret to trust a message, and the key to ask Stripe about it.
let worker: Worker | undefined;
let webhooks: Webhooks | undefined;
if (payments && stripeWebhookSecret !== undefined) {
  const events = new PostgresStripeEvents(pool);
  const started = new Worker(() => processNextEvent(events, payments, new Date()), WORKER_BREAK_MS);
  worker = started;
  webhooks = { reader: new StripeWebhooks(stripeWebhookSecret), wakeWorker: () => started.wake() };
} else if (payments) {
  console.log(
    "STRIPE_WEBHOOK_SECRET is not set, so a customer who pays stays on Free. See .env.example.",
  );
}

const server = buildApp(pool, payments, webhooks).listen(config.port, (error) => {
  if (error) {
    throw error;
  }
  console.log(`Listening on port ${config.port}`);
});

// Docker sends SIGTERM to stop the app. Finish the open requests and the worker's current message
// first, then close the database.
function shutDown(): void {
  console.log("Shutting down");
  server.close(async () => {
    await worker?.stop();
    await pool.end();
  });
}
process.once("SIGTERM", shutDown);
process.once("SIGINT", shutDown);
