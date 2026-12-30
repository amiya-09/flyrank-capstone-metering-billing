import Stripe from "stripe";
import { InvalidSignatureError } from "../logic/errors.js";
import type { StripeEvent } from "../logic/stripe-events.js";

/** Checks that a message really comes from Stripe, and reads the little I need from it. */
export class StripeWebhooks {
  constructor(private readonly secret: string) {}

  /**
   * Needs the body exactly as it arrived, because that text is what Stripe has signed. Returns
   * nothing for a message that can't change anyone's plan.
   */
  read(body: Buffer, signature: string): StripeEvent | undefined {
    const event = this.verify(body, signature);
    switch (event.type) {
      case "checkout.session.completed":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const { customer } = event.data.object;
        const customerId = typeof customer === "string" ? customer : customer?.id;
        return customerId ? { id: event.id, type: event.type, customerId } : undefined;
      }
      default:
        return undefined;
    }
  }

  private verify(body: Buffer, signature: string): Stripe.Event {
    try {
      // Also refuses a signature that is older than 5 minutes, so an old message can't be sent again.
      return Stripe.webhooks.constructEvent(body, signature, this.secret);
    } catch (error) {
      if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
        throw new InvalidSignatureError();
      }
      throw error;
    }
  }
}
