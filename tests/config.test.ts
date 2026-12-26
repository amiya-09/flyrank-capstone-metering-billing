import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const DATABASE_URL = "postgres://user:s3cret@db:5432/billing";

describe("loadConfig", () => {
  it("reads the port and the database address", () => {
    expect(loadConfig({ PORT: "4000", DATABASE_URL })).toEqual({
      port: 4000,
      databaseUrl: DATABASE_URL,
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
});
