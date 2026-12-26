import express from "express";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createPool } from "../src/data/pool.js";
import { errorHandler } from "../src/http/errors.js";
import { buildApp } from "../src/app.js";
import { testDatabaseUrl } from "./test-database.js";

const pool = createPool(testDatabaseUrl());
const app = buildApp(pool);

afterAll(() => pool.end());

describe("errors", () => {
  it("answers 404 in the shared error format for an unknown address", async () => {
    const response = await request(app).get("/nothing-here");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: "not_found", message: "There is nothing at GET /nothing-here." },
    });
  });

  it("answers 400 when the body is not valid JSON", async () => {
    const response = await request(app)
      .post("/anything")
      .set("Content-Type", "application/json")
      .send('{"inputTokens": ');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: { code: "invalid_json", message: "The request body is not valid JSON." },
    });
  });

  it("answers 413 when the body is too large", async () => {
    const response = await request(app)
      .post("/anything")
      .send({ text: "x".repeat(200_000) });

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe("body_too_large");
  });

  it("keeps the status of any other request Express can't read", async () => {
    const response = await request(app)
      .post("/anything")
      .set("Content-Type", "application/json; charset=unknown")
      .send("{}");

    expect(response.status).toBe(415);
    expect(response.body).toEqual({
      error: { code: "bad_request", message: "The request could not be read." },
    });
  });

  it("answers 500 for a bug, logs it and tells the caller nothing about it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const bug = new Error("password is s3cret");
    const broken = express();
    broken.get("/", () => {
      throw bug;
    });
    broken.use(errorHandler);

    const response = await request(broken).get("/");

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: { code: "internal_error", message: "Something went wrong on our side." },
    });
    expect(log).toHaveBeenCalledWith(expect.any(String), bug);
    log.mockRestore();
  });
});
