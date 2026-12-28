-- Each usage event keeps the prices it was made at, so a later price change can't change what old
-- usage cost. In micro-dollars. The three token prices are for 1 million tokens.

-- The defaults are the first price list. They are only for the events saved before this file.
ALTER TABLE usage_events
  ADD COLUMN call_price_micros integer NOT NULL DEFAULT 1000
    CHECK (call_price_micros >= 0),
  ADD COLUMN input_price_micros integer NOT NULL DEFAULT 2000000
    CHECK (input_price_micros >= 0),
  ADD COLUMN cached_input_price_micros integer NOT NULL DEFAULT 500000
    CHECK (cached_input_price_micros >= 0),
  -- Also the price of reasoning tokens
  ADD COLUMN output_price_micros integer NOT NULL DEFAULT 10000000
    CHECK (output_price_micros >= 0);

-- From here on the app must send the prices. Without this, an event saved without them would
-- quietly get the old ones.
ALTER TABLE usage_events
  ALTER COLUMN call_price_micros DROP DEFAULT,
  ALTER COLUMN input_price_micros DROP DEFAULT,
  ALTER COLUMN cached_input_price_micros DROP DEFAULT,
  ALTER COLUMN output_price_micros DROP DEFAULT;
