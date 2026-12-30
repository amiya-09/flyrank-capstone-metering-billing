export interface Config {
  port: number;
  databaseUrl: string;
  /** Without it the app still runs, but nobody can upgrade. */
  stripeSecretKey: string | undefined;
  /** Without it the app can't tell Stripe's messages from fake ones, so nobody's plan changes. */
  stripeWebhookSecret: string | undefined;
  /** Where a customer's browser reaches this app. Stripe sends them back there after paying. */
  publicUrl: string;
  /** The mail server. Without it, usage alerts are saved but not sent. */
  smtpUrl: string | undefined;
  /** The sender of the emails, for example: Billing <billing@example.com> */
  mailFrom: string;
}

/** Reads the settings once, at startup, so a missing one stops the app right away. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const port = readPort(env.PORT ?? "3000");
  return {
    port,
    databaseUrl: readDatabaseUrl(env.DATABASE_URL),
    stripeSecretKey: readStripeKey(env.STRIPE_SECRET_KEY),
    stripeWebhookSecret: readWebhookSecret(env.STRIPE_WEBHOOK_SECRET),
    publicUrl: readPublicUrl(env.PUBLIC_URL || `http://localhost:${port}`),
    smtpUrl: readSmtpUrl(env.SMTP_URL),
    mailFrom: readMailFrom(env.MAIL_FROM || "Usage Metering <billing@metering.example>"),
  };
}

function readPort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, but it is "${value}".`);
  }
  return port;
}

function readDatabaseUrl(value: string | undefined): string {
  if (!value) {
    throw new Error("DATABASE_URL is missing. See .env.example.");
  }
  // The value holds a password, so it must never be part of the message.
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new Error("DATABASE_URL must start with postgres://");
  }
  return value;
}

/** Only test keys get in, so this app can never move real money. */
function readStripeKey(value: string | undefined): string | undefined {
  // Docker Compose passes a key that isn't set as an empty text.
  if (!value) {
    return undefined;
  }
  // The value is a secret, or a live key by mistake, so it must never be part of the message.
  if (!/^(sk|rk)_test_/.test(value)) {
    throw new Error("STRIPE_SECRET_KEY must be a test key, which starts with sk_test_ or rk_test_.");
  }
  return value;
}

function readWebhookSecret(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  // The value is a secret, so it must never be part of the message.
  if (!value.startsWith("whsec_")) {
    throw new Error("STRIPE_WEBHOOK_SECRET must start with whsec_. See .env.example.");
  }
  return value;
}

function readPublicUrl(value: string): string {
  if (!/^https?:\/\//.test(value)) {
    throw new Error(`PUBLIC_URL must start with http:// or https://, but it is "${value}".`);
  }
  return value.replace(/\/+$/, "");
}

function readSmtpUrl(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  // The value can hold a password, so it must never be part of the message.
  if (!/^smtps?:\/\//.test(value)) {
    throw new Error("SMTP_URL must start with smtp:// or smtps://. See .env.example.");
  }
  return value;
}

function readMailFrom(value: string): string {
  if (!/[^\s@<]@[^\s@>]/.test(value)) {
    throw new Error(`MAIL_FROM must contain an email address, but it is "${value}".`);
  }
  return value;
}
