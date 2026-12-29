import { Router } from "express";
import { startCheckout, type BillingStore, type Payments } from "../../logic/checkout.js";
import { PaymentsNotSetUpError } from "../../logic/errors.js";
import { tenantIdOf } from "../api-key.js";

/** Gives a Free customer the link to the page where they pay for Pro. */
export function checkoutRoutes(store: BillingStore, payments: Payments | undefined): Router {
  const router = Router();

  router.post("/checkout", async (_req, res) => {
    if (!payments) {
      throw new PaymentsNotSetUpError();
    }
    res.json({ url: await startCheckout(store, payments, tenantIdOf(res)) });
  });

  return router;
}

/** Where Stripe sends the browser after a payment. A browser has no API key, so this is open. */
export function checkoutPages(): Router {
  const router = Router();

  router.get("/checkout/success", (_req, res) => {
    // Anyone can open this address, so it proves nothing and changes nothing.
    res
      .type("text/plain")
      .send(
        "Thank you. Your plan changes to Pro as soon as Stripe confirms the payment. You can close this page.\n",
      );
  });

  return router;
}
