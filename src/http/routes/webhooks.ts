import express, { Router } from "express";
import { WebhooksNotSetUpError } from "../../logic/errors.js";
import type { StripeEvent, StripeEventInbox } from "../../logic/stripe-events.js";

export interface Webhooks {
  /** Throws if the message doesn't come from Stripe. Returns nothing if I have no use for it. */
  reader: { read(body: Buffer, signature: string): StripeEvent | undefined };
  /** Called after a message was saved, so the worker doesn't have to wait for its next look. */
  wakeWorker(): void;
}

/**
 * Stripe calls this address when something has changed. It needs no API key, because the signature
 * proves who is calling. It only saves the message, so Stripe gets its answer right away.
 */
export function webhookRoutes(inbox: StripeEventInbox, webhooks: Webhooks | undefined): Router {
  const router = Router();

  // The raw text and not JSON, because the signature is made over the raw text.
  const rawBody = express.raw({ type: () => true, limit: "1mb" });

  router.post("/webhooks/stripe", rawBody, async (req, res) => {
    if (!webhooks) {
      throw new WebhooksNotSetUpError();
    }
    // Without a body, Express leaves out the buffer.
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const event = webhooks.reader.read(body, req.get("Stripe-Signature") ?? "");
    if (!event) {
      res.json({ result: "ignored" });
      return;
    }

    if (!(await inbox.save(event, new Date()))) {
      res.json({ result: "duplicate" });
      return;
    }
    webhooks.wakeWorker();
    res.json({ result: "saved" });
  });

  return router;
}
