import type { Outcome } from "./logic/stripe-events.js";

/**
 * Works through the saved messages from Stripe, one at a time, outside of any request. The messages
 * are in the database, so a restart loses nothing.
 */
export class Worker {
  private stopping = false;
  private woken = false;
  private endBreak = () => {};
  private readonly finished: Promise<void>;

  constructor(
    /** Handles one message. Returns nothing if there is none to handle. */
    private readonly handleNext: () => Promise<Outcome | undefined>,
    /** How long to wait before looking again by itself, for messages that must be tried again */
    private readonly breakMs: number,
  ) {
    this.finished = this.run();
  }

  /** There is a new message, so don't wait for the next look. */
  wake(): void {
    this.woken = true;
    this.endBreak();
  }

  /** Finishes the current message first. */
  stop(): Promise<void> {
    this.stopping = true;
    this.endBreak();
    return this.finished;
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      this.woken = false;
      const outcome = await this.look();
      // Take a break only if nothing was left, and nothing arrived while I was looking.
      if (!outcome && !this.woken && !this.stopping) {
        await this.takeBreak();
      }
    }
  }

  private async look(): Promise<Outcome | undefined> {
    try {
      const outcome = await this.handleNext();
      if (outcome) {
        report(outcome);
      }
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("The worker could not look for messages:", message);
      return undefined;
    }
  }

  private async takeBreak(): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.breakMs);
      this.endBreak = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}

function report(outcome: Outcome): void {
  const { id, type, customerId } = outcome.event;
  const message = `Stripe message ${id} for customer ${customerId}`;
  switch (outcome.result) {
    case "done":
      console.log(`${message} is done: ${type}`);
      return;
    case "ignored":
      console.log(`${message} is ignored, because I don't know this customer`);
      return;
    case "retry": {
      const { tries, error, nextTryAt, alert } = outcome;
      if (alert) {
        console.error(
          `ALERT: ${message} has failed ${tries} times. I will keep trying. Last error: ${error}`,
        );
        return;
      }
      console.log(`${message} failed. Next try: ${nextTryAt.toISOString()}. Error: ${error}`);
      return;
    }
    case "failed":
      console.error(
        `ALERT: ${message} has failed ${outcome.tries} times, so I gave up. Last error: ${outcome.error}`,
      );
  }
}
