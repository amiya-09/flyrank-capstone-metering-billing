-- Where a customer gets their usage alerts. So far the only customers are the demo ones. They get a
-- made-up address here, and the seed command gives them their real one.
ALTER TABLE tenants ADD COLUMN email text;
UPDATE tenants SET email = 'unknown-' || id || '@customer.example';
ALTER TABLE tenants
  ALTER COLUMN email SET NOT NULL,
  -- One address without spaces or line breaks, so it can't add anything to the email.
  ADD CONSTRAINT tenants_email_check CHECK (email ~ '^[^\s@]+@[^\s@]+$');

CREATE TABLE usage_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants,
  period_id uuid NOT NULL,
  counted text NOT NULL CHECK (counted IN ('calls', 'tokens')),
  -- In percent of the limit
  threshold integer NOT NULL CHECK (threshold IN (80, 100)),
  -- How things were when the alert was saved, for the text of the email
  used integer NOT NULL CHECK (used >= 0),
  usage_limit integer NOT NULL CHECK (usage_limit > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),

  -- However many requests follow, a customer hears it once.
  CONSTRAINT usage_alerts_once_per_period UNIQUE (period_id, counted, threshold),
  CONSTRAINT usage_alerts_period_of_same_tenant
    FOREIGN KEY (tenant_id, period_id) REFERENCES usage_periods (tenant_id, id)
);

-- For the worker, which asks for the next alert that is due
CREATE INDEX usage_alerts_due ON usage_alerts (next_attempt_at) WHERE status = 'pending';
