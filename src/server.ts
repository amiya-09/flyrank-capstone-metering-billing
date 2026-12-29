import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { migrate } from "./data/migrate.js";
import { createPool } from "./data/pool.js";
import { StripePayments } from "./data/stripe-payments.js";

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl);

for (const name of await migrate(pool)) {
  console.log(`Ran migration ${name}`);
}

const { stripeSecretKey, publicUrl } = config;
const payments =
  stripeSecretKey === undefined
    ? undefined
    : new StripePayments(stripeSecretKey, `${publicUrl}/checkout/success`);
if (!payments) {
  console.log("STRIPE_SECRET_KEY is not set, so nobody can upgrade to Pro. See .env.example.");
}

const server = buildApp(pool, payments).listen(config.port, (error) => {
  if (error) {
    throw error;
  }
  console.log(`Listening on port ${config.port}`);
});

// Docker sends SIGTERM to stop the app. Finish the open requests first, then close the database.
function shutDown(): void {
  console.log("Shutting down");
  server.close(() => {
    void pool.end();
  });
}
process.once("SIGTERM", shutDown);
process.once("SIGINT", shutDown);
