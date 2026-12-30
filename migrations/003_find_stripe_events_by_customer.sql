-- A saved Stripe message only says whose subscription to look up. I ask Stripe for everything this
-- customer has, and not for one subscription, so a message about an old one can't end a new one.
-- No version of the app has written to this table yet, so there are no rows to change.
ALTER TABLE stripe_events RENAME COLUMN stripe_subscription_id TO stripe_customer_id;
ALTER TABLE stripe_events ALTER COLUMN stripe_customer_id SET NOT NULL;
