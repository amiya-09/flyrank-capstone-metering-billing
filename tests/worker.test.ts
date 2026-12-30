import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "../src/logic/stripe-events.js";
import { Worker } from "../src/worker.js";

const NEVER = 1_000_000;
const event = { id: "evt_1", type: "customer.subscription.updated", customerId: "cus_1" };
const done: Outcome = { result: "done", event };

let worker: Worker | undefined;
let log: ReturnType<typeof vi.spyOn>;
let alarm: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  alarm = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await worker?.stop();
  vi.restoreAllMocks();
});

/** A job that gives these outcomes one after the other, and then has nothing left to do. */
function jobWith(...outcomes: (Outcome | Error)[]) {
  return vi.fn(async () => {
    const outcome = outcomes.shift();
    if (outcome instanceof Error) {
      throw outcome;
    }
    return outcome;
  });
}

describe("Worker", () => {
  it("handles what is already waiting when the app starts, until nothing is left", async () => {
    const job = jobWith(done, done, done);

    worker = new Worker(job, NEVER);

    await expect.poll(() => job.mock.calls.length).toBe(4);
  });

  it("starts at once when it is woken up", async () => {
    const job = jobWith();
    worker = new Worker(job, NEVER);
    await expect.poll(() => job.mock.calls.length).toBe(1);

    worker.wake();

    await expect.poll(() => job.mock.calls.length).toBe(2);
  });

  it("looks again when it is woken up in the middle of a look", async () => {
    let finish = () => {};
    const job = vi.fn(
      () => new Promise<undefined>((resolve) => (finish = () => resolve(undefined))),
    );
    worker = new Worker(job, NEVER);

    worker.wake();
    finish();

    await expect.poll(() => job.mock.calls.length).toBe(2);
    finish();
  });

  it("looks by itself from time to time, for the messages that must be tried again", async () => {
    const job = jobWith();

    worker = new Worker(job, 5);

    await expect.poll(() => job.mock.calls.length).toBeGreaterThan(3);
  });

  it("goes on after an error, such as a database that is away", async () => {
    const job = jobWith(new Error("no database"), done);

    worker = new Worker(job, 5);

    await expect.poll(() => job.mock.calls.length).toBeGreaterThan(2);
    expect(alarm).toHaveBeenCalledWith("The worker could not look for messages:", "no database");
  });

  it("finishes the message it is working on before it stops, and then does no more", async () => {
    let finish = () => {};
    const job = vi.fn(() => new Promise<Outcome>((resolve) => (finish = () => resolve(done))));
    worker = new Worker(job, 5);
    let stopped = false;

    const stopping = worker.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    finish();
    await stopping;

    expect(job).toHaveBeenCalledTimes(1);
  });

  it("writes an alert only when someone should look", async () => {
    const retry = { result: "retry", event, error: "connection refused", nextTryAt: new Date(0) } as const;
    const job = jobWith(
      { ...retry, tries: 1, alert: false },
      { ...retry, tries: 5, alert: true },
      { result: "failed", event, error: "connection refused", tries: 77, alert: true },
    );

    worker = new Worker(job, NEVER);
    await expect.poll(() => job.mock.calls.length).toBe(4);

    expect(log.mock.calls.flat().join("\n")).toContain("evt_1");
    expect(alarm.mock.calls.flat()).toEqual([
      "ALERT: Stripe message evt_1 for customer cus_1 has failed 5 times. I will keep trying. Last error: connection refused",
      "ALERT: Stripe message evt_1 for customer cus_1 has failed 77 times, so I gave up. Last error: connection refused",
    ]);
  });
});
