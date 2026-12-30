import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const DATABASE_URL = "postgres://user:s3cret@db:5432/billing";

describe("loadConfig", () => {
  it("reads the port and the database address", () => {
    expect(loadConfig({ PORT: "4000", DATABASE_URL })).toEqual({
      port: 4000,
      databaseUrl: DATABASE_URL,
      stripeSecretKey: undefined,
      stripeWebhookSecret: undefined,
      publicUrl: "http://localhost:4000",
    });
  });

  it("uses port 3000 when none is set", () => {
    expect(loadConfig({ DATABASE_URL }).port).toBe(3000);
  });

  it("refuses to start without a database address", () => {
    expect(() => loadConfig({})).toThrow("DATABASE_URL is missing");
  });

  it.each(["abc", "0", "65536", "30.5", "3000abc"])("refuses the port %s", (PORT) => {
    expect(() => loadConfig({ PORT, DATABASE_URL })).toThrow("PORT must be a whole number");
  });

  it("does not put a bad database address in the error, because it holds a password", () => {
    const load = () => loadConfig({ DATABASE_URL: "mysql://user:s3cret@db/billing" });

    expect(load).toThrow("DATABASE_URL must start with postgres://");
    expect(load).not.toThrow("s3cret");
  });

  it.each(["sk_test_abc", "rk_test_abc"])("accepts the test key %s", (STRIPE_SECRET_KEY) => {
    expect(loadConfig({ DATABASE_URL, STRIPE_SECRET_KEY }).stripeSecretKey).toBe(STRIPE_SECRET_KEY);
  });

  it("starts without a Stripe key, also when Docker passes it on as an empty text", () => {
    expect(loadConfig({ DATABASE_URL, STRIPE_SECRET_KEY: "" }).stripeSecretKey).toBeUndefined();
  });

  it.each(["sk_live_s3cret", "rk_live_s3cret", "pk_test_s3cret", "s3cret"])(
    "refuses the Stripe key %s, and doesn't repeat it in the error",
    (STRIPE_SECRET_KEY) => {
      const load = () => loadConfig({ DATABASE_URL, STRIPE_SECRET_KEY });

      expect(load).toThrow("STRIPE_SECRET_KEY must be a test key");
      expect(load).not.toThrow("s3cret");
    },
  );

  it("reads the webhook secret, and starts without one", () => {
    const load = (STRIPE_WEBHOOK_SECRET?: string) =>
      loadConfig({ DATABASE_URL, STRIPE_WEBHOOK_SECRET }).stripeWebhookSecret;

    expect(load("whsec_abc")).toBe("whsec_abc");
    expect(load("")).toBeUndefined();
    expect(load()).toBeUndefined();
  });

  it("refuses something else in place of the webhook secret, and doesn't repeat it", () => {
    const load = () => loadConfig({ DATABASE_URL, STRIPE_WEBHOOK_SECRET: "sk_test_s3cret" });

    expect(load).toThrow("STRIPE_WEBHOOK_SECRET must start with whsec_");
    expect(load).not.toThrow("s3cret");
  });

  it("reads the public address, without a slash at the end", () => {
    const load = (PUBLIC_URL: string) => loadConfig({ DATABASE_URL, PUBLIC_URL }).publicUrl;

    expect(load("https://billing.example.com/")).toBe("https://billing.example.com");
    expect(() => load("billing.example.com")).toThrow("PUBLIC_URL must start with http");
  });
});
