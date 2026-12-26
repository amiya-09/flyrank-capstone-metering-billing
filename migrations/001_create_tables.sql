-- The reasons behind these tables are in docs/DESIGN.md.
-- All times are UTC. Money is in micro-dollars: 1 dollar is 1,000,000.

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  stripe_customer_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants,
  -- SHA-256 in hex. The check refuses a real key that is put here by mistake.
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE INDEX api_keys_tenant_id ON api_keys (tenant_id);

CREATE TABLE plans (
  id text PRIMARY KEY CHECK (id IN ('free', 'pro')),
  call_limit integer NOT NULL CHECK (call_limit > 0),
  token_limit integer NOT NULL CHECK (token_limit > 0),
  monthly_price_micros integer NOT NULL CHECK (monthly_price_micros >= 0)
);

CREATE TABLE subscriptions (
  -- The tenant is the primary key, so a tenant can't have two subscriptions.
  tenant_id uuid PRIMARY KEY REFERENCES tenants,
  plan_id text NOT NULL REFERENCES plans,
  status text NOT NULL CHECK (status IN ('active', 'past_due', 'unpaid')),
  stripe_subscription_id text UNIQUE,
  current_period_start timestamptz,
  current_period_end timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),

  CHECK (current_period_start < current_period_end),
  -- Nobody can be on Pro without a Stripe subscription, and Free never has one.
  CONSTRAINT subscriptions_pro_comes_from_stripe CHECK (
    CASE plan_id
      WHEN 'pro' THEN num_nulls(stripe_subscription_id, current_period_start, current_period_end) = 0
      ELSE num_nonnulls(stripe_subscription_id, current_period_start, current_period_end) = 0
        AND status = 'active'
    END
  )
);

CREATE TABLE usage_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants,
  plan_id text NOT NULL REFERENCES plans,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  closed_at timestamptz,

  CHECK (starts_at < ends_at),
  -- The same period can't be created twice, so a repeated webhook can't reset the usage.
  UNIQUE (tenant_id, plan_id, starts_at),
  -- Only here so that usage_events can point at a period and its tenant together.
  UNIQUE (tenant_id, id)
);

CREATE UNIQUE INDEX usage_periods_one_open ON usage_periods (tenant_id) WHERE closed_at IS NULL;

CREATE TABLE usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants,
  period_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 255),
  -- Tells a real retry apart from a different request that reuses the key.
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  cached_input_tokens integer NOT NULL CHECK (cached_input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  reasoning_tokens integer NOT NULL CHECK (reasoning_tokens >= 0),
  -- The answer the first request got. A retry gets the same one back.
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  -- One key, one usage event.
  UNIQUE (tenant_id, idempotency_key),
  -- An event can't be counted in another tenant's period.
  CONSTRAINT usage_events_period_of_same_tenant
    FOREIGN KEY (tenant_id, period_id) REFERENCES usage_periods (tenant_id, id)
);

-- For adding up the usage of one period
CREATE INDEX usage_events_period ON usage_events (tenant_id, period_id);

CREATE TABLE stripe_events (
  -- Stripe's own event ID, so the same event can't be saved twice.
  id text PRIMARY KEY,
  type text NOT NULL,
  stripe_subscription_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- For the worker, which asks for the next event that is due
CREATE INDEX stripe_events_due ON stripe_events (next_attempt_at) WHERE status = 'pending';
