import { describe, expect, it } from "vitest";
import { alertEmail } from "../src/logic/alert-email.js";
import type { UsageAlert } from "../src/logic/usage-alerts.js";

const NOW = new Date("2026-01-10T12:00:00Z");
const ALERT: UsageAlert = {
  id: "alert-1",
  customerName: "Northwind Books",
  email: "billing@northwind-books.example",
  planId: "free",
  periodEndsAt: new Date("2026-02-01T00:00:00Z"),
  counted: "calls",
  threshold: 80,
  used: 800,
  limit: 1_000,
};

const write = (alert: Partial<UsageAlert> = {}, now = NOW) =>
  alertEmail({ ...ALERT, ...alert }, now);

describe("alertEmail", () => {
  it("warns at 80%, before anything is refused", () => {
    expect(write()).toEqual({
      id: "alert-1",
      to: "billing@northwind-books.example",
      subject: "You have used at least 80% of your API calls",
      text: `Hello Northwind Books,

You have used 800 of 1,000 API calls on the Free plan. Once you reach the limit, new requests are refused.

Your limit resets on 1 February 2026 at 00:00 UTC. If you need more before then, you can upgrade to Pro.
`,
    });
  });

  it("says at 100% that requests are refused", () => {
    const { subject, text } = write({ threshold: 100, used: 1_000 });

    expect(subject).toBe("You have used all your API calls");
    expect(text).toContain(
      "You have used 1,000 of 1,000 API calls on the Free plan. New requests are refused until your limit resets.",
    );
  });

  it("speaks of tokens when it is about tokens", () => {
    const tokens = { counted: "tokens", used: 100_000, limit: 100_000 } as const;

    expect(write({ ...tokens, used: 93_000 }).subject).toBe(
      "You have used at least 80% of your AI tokens",
    );
    const { subject, text } = write({ ...tokens, threshold: 100 });
    expect(subject).toBe("You have used all your AI tokens");
    // A request without any tokens would still go through.
    expect(text).toContain("New requests that use tokens are refused until your limit resets.");
  });

  it("doesn't suggest Pro to a customer who is on Pro", () => {
    const { text } = write({ planId: "pro", used: 8_000, limit: 10_000 });

    expect(text).toContain("8,000 of 10,000 API calls on the Pro plan");
    expect(text).not.toContain("upgrade");
  });

  it("names no date when Pro is waiting for its renewal, because only Stripe knows it", () => {
    const { text } = write({ planId: "pro" }, new Date("2026-02-01T00:00:00Z"));

    expect(text).toContain("Your limit resets once your renewal is confirmed.");
    expect(text).not.toContain("February");
  });
});
