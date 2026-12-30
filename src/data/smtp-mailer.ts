import { createTransport } from "nodemailer";
import type { Email, Mailer } from "../logic/usage-alerts.js";

/** How long the mail server may stay silent. The worker holds a database connection meanwhile. */
const TIMEOUT_MS = 10_000;

/** The only code that sends email. */
export class SmtpMailer implements Mailer {
  private readonly transport;
  /** The part after the @ of the sender */
  private readonly domain: string;

  constructor(
    smtpUrl: string,
    private readonly from: string,
    timeoutMs = TIMEOUT_MS,
  ) {
    this.transport = createTransport({
      url: smtpUrl,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
    });
    this.domain = /@([^\s@>]+)/.exec(from)![1]!;
  }

  async send({ id, to, subject, text }: Email): Promise<void> {
    await this.transport.sendMail({
      from: this.from,
      to,
      subject,
      text,
      messageId: `<${id}@${this.domain}>`,
    });
  }
}
