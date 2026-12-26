import express, { type Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../src/http/errors.js";
import { buildApp } from "../src/app.js";
import { addCustomer } from "./customers.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let database: TestDatabase;
let app: Express;
let authorization: string;

beforeAll(async () => {
  database = await createTestDatabase();
  app = buildApp(database.pool);
  authorization = `Bearer ${(await addCustomer(database.pool)).apiKey}`;
});

afterAll(() => database.drop());

describe("errors", () => {
  it("answers 404 in the shared error format for an unknown address", async () => {
    const response = await request(app)
      .get("/nothing-here")
      .set("Authorization", authorization);

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: "not_found", message: "There is nothing at GET /nothing-here." },
    });
  });

  it("answers 400 when the body is not valid JSON", async () => {
    const response = await request(app)
      .post("/anything")
      .set("Authorization", authorization)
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
      .set("Authorization", authorization)
      .send({ text: "x".repeat(200_000) });

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe("body_too_large");
  });

  it("keeps the status of any other request Express can't read", async () => {
    const response = await request(app)
      .post("/anything")
      .set("Authorization", authorization)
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
