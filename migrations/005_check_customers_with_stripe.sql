-- Once a night I ask Stripe about every customer it knows. Each customer has their own next check, so
-- nothing is skipped if the app was off. The customers from before this file are due at once.
ALTER TABLE tenants
  ADD COLUMN next_stripe_check_at timestamptz NOT NULL DEFAULT now(),
  -- How often the check that is due has failed
  ADD COLUMN stripe_check_failures integer NOT NULL DEFAULT 0 CHECK (stripe_check_failures >= 0),
  ADD COLUMN stripe_check_error text;

-- For the worker, which asks for the next check that is due
CREATE INDEX tenants_stripe_check_due ON tenants (next_stripe_check_at)
  WHERE stripe_customer_id IS NOT NULL;
