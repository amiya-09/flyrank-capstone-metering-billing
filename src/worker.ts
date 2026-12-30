export interface Job<Outcome> {
  /** For the log, for example "messages from Stripe" */
  lookingFor: string;
  /** Handles one of them. Returns nothing if there is none to handle. */
  handleNext: () => Promise<Outcome | undefined>;
  /** Writes to the log what happened. */
  report: (outcome: Outcome) => void;
  /** How long to wait before looking again by itself */
  breakMs: number;
}

/**
 * Works through what is waiting in the database, one at a time, outside of any request. It is in the
 * database, so a restart loses nothing.
 */
export class Worker<Outcome> {
  private stopping = false;
  private woken = false;
  private endBreak = () => {};
  private readonly finished: Promise<void>;

  constructor(private readonly job: Job<Outcome>) {
    this.finished = this.run();
  }

  /** Something new is waiting, so don't wait for the next look. */
  wake(): void {
    this.woken = true;
    this.endBreak();
  }

  /** Finishes the current one first. */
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
      const outcome = await this.job.handleNext();
      if (outcome) {
        this.job.report(outcome);
      }
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`The worker could not look for ${this.job.lookingFor}:`, message);
      return undefined;
    }
  }

  private async takeBreak(): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.job.breakMs);
      this.endBreak = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
