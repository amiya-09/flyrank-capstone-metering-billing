import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SmtpMailer } from "../src/data/smtp-mailer.js";

const EMAIL = {
  id: "alert-1",
  to: "billing@northwind-books.example",
  subject: "You have used all your API calls",
  text: "Hello Northwind Books,\n\nYou have used 1,000 of 1,000 API calls.\n",
};

let server: Server;
let sockets: Socket[];
let commands: string[];
let messages: string[];
/** What the server says to an address. A test can make it refuse, or say nothing at all. */
let answerToAddress: string | undefined;
let greeting: string | undefined;

/** Speaks just enough SMTP to take an email. */
beforeEach(async () => {
  sockets = [];
  commands = [];
  messages = [];
  answerToAddress = "250 OK";
  greeting = "220 test";
  server = createServer((socket) => {
    sockets.push(socket);
    let message: string[] | undefined;
    let rest = "";
    const say = (line: string) => socket.write(`${line}\r\n`);
    if (greeting !== undefined) say(greeting);
    socket.on("error", () => {});
    socket.on("data", (data) => {
      const lines = (rest + data.toString()).split("\r\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (message) {
          if (line === ".") {
            messages.push(message.join("\n"));
            message = undefined;
            say("250 OK");
          } else {
            message.push(line);
          }
          continue;
        }
        commands.push(line);
        if (/^RCPT/.test(line)) {
          if (answerToAddress !== undefined) say(answerToAddress);
        } else if (/^DATA/.test(line)) {
          message = [];
          say("354 go on");
        } else if (/^QUIT/.test(line)) {
          socket.end("221 bye\r\n");
        } else {
          say("250 OK");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  sockets.forEach((socket) => socket.destroy());
  await new Promise((resolve) => server.close(resolve));
});

function mailer(timeoutMs?: number) {
  const { port } = server.address() as AddressInfo;
  return new SmtpMailer(`smtp://127.0.0.1:${port}`, "Billing <billing@metering.example>", timeoutMs);
}

describe("SmtpMailer", () => {
  it("sends the email to the customer, and to nobody else", async () => {
    await mailer().send(EMAIL);

    expect(commands.filter((command) => /^(MAIL|RCPT)/.test(command))).toEqual([
      expect.stringContaining("MAIL FROM:<billing@metering.example>"),
      expect.stringContaining("RCPT TO:<billing@northwind-books.example>"),
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("From: Billing <billing@metering.example>");
    expect(messages[0]).toContain("Subject: You have used all your API calls");
    expect(messages[0]).toContain("You have used 1,000 of 1,000 API calls.");
  });

  it("gives a second copy of an alert the same Message-ID", async () => {
    await mailer().send(EMAIL);
    await mailer().send(EMAIL);

    for (const message of messages) {
      expect(message).toContain("Message-ID: <alert-1@metering.example>");
    }
    expect(messages).toHaveLength(2);
  });

  it("fails when the server refuses the address", async () => {
    answerToAddress = "550 no such mailbox";

    await expect(mailer().send(EMAIL)).rejects.toThrow("no such mailbox");
  });

  it("fails when nobody is listening", async () => {
    const unused = mailer();
    await new Promise((resolve) => server.close(resolve));

    await expect(unused.send(EMAIL)).rejects.toThrow("ECONNREFUSED");
  });

  it("gives up when the server stops answering, so the worker isn't stuck", async () => {
    answerToAddress = undefined;

    await expect(mailer(50).send(EMAIL)).rejects.toThrow(/timeout/i);
  });

  it("gives up when the server never says anything", async () => {
    greeting = undefined;

    await expect(mailer(50).send(EMAIL)).rejects.toThrow(/timeout|greeting/i);
  });
});
