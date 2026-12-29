# Design: Usage Metering & Billing Engine

## The problem

A company sells software by subscription. For each customer it needs to know three things: how much they have used, what that costs, and whether they have reached their limit. The hard part is staying correct when things go wrong. A request gets sent twice, a webhook arrives late, or two calls land at the same moment when only one is left.

My service answers those three questions, and it learns from Stripe who is on which plan. It has two plans, two usage types (API calls and AI tokens) and one pretend paid action. There is no real AI and no real money.

## Three rules everything follows

1. **One key, one usage event.** A retry never counts twice.
2. **The limit is exact.** Call 1,000 of 1,000 is allowed, and call 1,001 is refused.
3. **Stripe holds the truth about payments.** My database changes a plan only after a verified webhook, never because a browser reached a success page.

## Layers

```
HTTP       routes, API key check, input checks, status codes
  |
Logic      metering, quota, pricing, periods, subscription sync
  |
Data       SQL queries              Stripe gateway   the only code that calls Stripe

Worker     runs the same logic outside the request, for saved Stripe events
```

The logic layer knows nothing about Express, SQL or the Stripe library. It also gets the current time passed in, so I can test month ends without waiting for one.

## Tables

IDs, `created_at` and similar columns are left out. All times are UTC. Money is a whole number of micro-dollars, where 1 dollar is 1,000,000.

| Table | What it holds | Rules the database enforces |
| --- | --- | --- |
| `tenants` | Name, `stripe_customer_id` | One tenant per Stripe customer |
| `api_keys` | `tenant_id`, `key_hash`, `revoked_at` | Hash is unique. The real key is never stored |
| `plans` | `free` or `pro`, call limit, token limit, monthly price | Limits are above zero |
| `subscriptions` | `tenant_id`, `plan_id`, `status`, `stripe_subscription_id`, period start and end from Stripe | One row per tenant. Free tenants have one too. Pro is only possible with a Stripe subscription |
| `usage_periods` | `tenant_id`, `plan_id`, `starts_at`, `ends_at`, `closed_at` | Only one open period per tenant. The same period can't be created twice |
| `usage_events` | `tenant_id`, `period_id`, `idempotency_key`, `request_hash`, four token counts, four prices, `response` | `(tenant_id, idempotency_key)` is unique. Counts and prices can't be negative. The period must belong to the same tenant |
| `stripe_events` | Stripe's event ID, type, subscription ID, `status`, `attempts`, `next_attempt_at`, `last_error` | Event ID is unique |

One usage event is one billable request. It counts as one API call and also carries its tokens, so a request can never be half recorded.

I add up usage from the events each time and don't keep a separate counter. A period has at most 10,000 events, and a counter could drift away from the events it is meant to match.

| Plan | API calls | AI tokens | Price |
| --- | --- | --- | --- |
| Free | 1,000 | 100,000 | $0 |
| Pro | 10,000 | 1,000,000 | $29 a month |

## Usage periods

A period is the stretch of time that one allowance covers. Each event belongs to a period by ID, not by comparing dates, so an event can never fall into two periods.

- **Free:** the calendar month. The next period opens on the first request or usage check after the 1st.
- **Pro:** the dates Stripe gives me for the subscription.
- **Plan change:** the open period closes and a new one starts at 0. Old events stay for history and cost.
- **Late renewal:** if Stripe's renewal webhook is late, usage keeps counting in the old Pro period until it arrives. A customer who is already at their limit stays blocked until then. I accept that, because otherwise I would hand out a new allowance for a renewal that Stripe may never confirm.

## API

Every call except the webhook and `/health` needs `Authorization: Bearer <api key>`. The tenant comes only from that key. A `tenantId` in the body is ignored. The check comes before everything else, so an address that doesn't exist also answers `401` when no key is sent.

### `POST /generate`

Needs an `Idempotency-Key` header of 1 to 255 characters. The token counts are sent in, because the AI is simulated:

```json
{ "inputTokens": 1000, "cachedInputTokens": 2000, "outputTokens": 500, "reasoningTokens": 300 }
```

All four are required, even when one is 0. If a missing count were taken as 0, a misspelled name would lower the bill without anyone noticing.

The four counts don't overlap, so this request uses 3,800 tokens of the allowance. The answer is `200` with the event ID, the usage recorded and the cost of this request, as `"costMicros": 12000`.

### `GET /usage`

Returns the plan, its status, the period dates, used, limit and remaining for calls and tokens, and the usage cost so far. The $29 plan price is not part of that cost.

`earlierPeriods` lists the last 12 periods before this one, with the newest first. Each has its plan, dates, usage and cost. A month's cost is only final once the month is over, so a customer must still be able to see it then. After an upgrade, the Free usage from before it is in this list. A period in which nothing was used is left out.

It also answers at the limit and after a failed payment, because that is when a customer most needs to look. It uses the same lock as a billable request, because the first check of a month opens the new period.

### `POST /checkout`

Creates a Stripe Checkout page for Pro and returns its URL. It changes nothing in the plan. A tenant that already has a Pro subscription gets `409`.

### `POST /webhooks/stripe`

Checks Stripe's signature, saves the event and answers `200`. The worker does the rest.

### `GET /health`

Answers `200` when the database can be reached and `503` when it can't. It needs no key, because Docker calls it to check that the app is up, and it says nothing about any customer.

### Errors

Every error has the same shape, with a code for programs and a message for people:

```json
{ "error": { "code": "quota_exceeded", "message": "You have used 1,000 of 1,000 API calls on the Free plan. Your limit resets on 1 February 2027 at 00:00 UTC. Upgrading to Pro gives you 10,000." } }
```

| Status | When |
| --- | --- |
| `400` | Bad input, a missing idempotency key, or a webhook with a bad signature |
| `401` | The API key is missing, wrong or cancelled |
| `402` | A Pro customer's payment has failed |
| `404`, `413`, `415` | The address doesn't exist, the body is too large, or its format can't be read |
| `409` | The same idempotency key with a different request, or a second Pro subscription |
| `429` | This request would go over the call or token limit. Sent with `Retry-After` when I know the reset date and waiting helps |
| `500` | A bug on my side. The details go to the log and not to the caller |
| `503` | The database or Stripe can't be reached. It is safe to send the request again with the same key |

A request is allowed or refused as a whole. With 98,000 of 100,000 tokens used, a request for 3,800 gets a `429`, and a request for 2,000 still fits.

Two cases of `429` come without `Retry-After`. A request that is larger than the whole allowance would never fit, so the message says to send a smaller one or upgrade. And when a Pro renewal is late, only Stripe can say when the next period starts.

## Idempotency plan

### Billable requests

All of this happens in one database transaction:

1. Lock the tenant's row. Another request from the same tenant waits here, and other tenants are not affected.
2. Look up the idempotency key for this tenant.
   - Found, same request: return the saved response, with an `Idempotent-Replayed: true` header. Nothing new is recorded.
   - Found, different request: `409`. This is a mistake, not a retry.
3. If the payment has failed: `402`.
4. Find the open period, and add this request to what is already used. If calls or tokens would go over the limit: `429`.
5. Work out the cost. Save the event together with its prices and its response, and commit.

The key is checked before the limit, so a retry of call 1,000 gets its original answer and not a `429`.

Keys never expire. The key is saved on the event, which I keep anyway, so even a very late retry can't count twice. A retry after the month has ended still counts only in the old month.

A refused request saves nothing and doesn't use up its key. The customer can send it again after upgrading. If the server crashes halfway, the transaction is undone and the retry starts clean.

The lock keeps the limit exact. The unique rule on the key is a second guard: even if my code had a bug, the database would refuse the duplicate.

### Stripe webhooks

I listen for `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`. Any other type gets a `200` and is ignored.

Stripe can send an event twice, and it doesn't promise the right order. So I use the webhook as a signal that something changed, and then ask Stripe for the current state.

1. Check the signature on the raw body. Fake: `400`, and nothing is saved.
2. Save the event ID. If it is already there, answer `200` and stop.
3. The worker takes one event at a time and fetches that subscription from Stripe. It finds the tenant by the Stripe customer ID I saved at Checkout.
4. In one transaction it locks the tenant, updates the plan, opens a new period if the plan or the Stripe dates changed, and marks the event as done.

If the worker crashes, either everything in step 4 was saved or nothing was. Running it again finds the period already open, so usage isn't reset. If a step fails, the worker tries again with longer waits. After the last try it marks the event as failed and logs an alert.

| Stripe says | What I do |
| --- | --- |
| `active` | Pro |
| `past_due` or `unpaid` | Stay on Pro, but billable requests get `402` |
| `canceled` | Back to Free, with a new period |
| `incomplete` or `incomplete_expired` | Nothing. The first payment never went through |

A message about an old subscription can't end the current one.

## Cost

Prices live in one config file and are pinned by tests. Token prices are per million tokens, because one cached token costs half a micro-dollar.

| Usage | Micro-dollars |
| --- | --- |
| 1 API call | 1,000 |
| 1 million input tokens | 2,000,000 |
| 1 million cached input tokens | 500,000 |
| 1 million output or reasoning tokens | 10,000,000 |

I add up the tokens by type first, work out the cost, and round once at the end. Half a micro-dollar rounds up. The example request above costs 12,000 micro-dollars, or $0.012.

Each event keeps the four prices it was recorded at. If I change a price, old usage keeps its old cost, past months stay the same, and I can show how any cost was worked out. When one period has events at different prices, each part is priced with its own, and the total is still rounded once.

Because of that rounding, the costs of single requests can add up to slightly more than the total. Two requests with one cached token each show 1,001 and 1,001, but together they cost 2,001. The total is the correct figure. The gap is at most half a micro-dollar per request, so half a cent on a full Pro allowance.

## What I am not building

**My main non-goal is charging for extra usage.** At the limit, requests stop. There are no overage charges, invoices or proration.

I also leave out user logins, a dashboard and a page to update a failed card.

## Known limits

- The caller sends the token counts. That is fine for a simulation, but a real service would measure them itself.
- The first Free period after Pro ends can be short, and it still gets the full 1,000 calls.
- Stripe can move a subscription to its new dates about an hour before it tries to collect the renewal payment. The new allowance is open in that gap. If the payment then fails, the next request gets `402`.
- Requests from one tenant wait for each other, and each one that waits holds one of the app's ten database connections. A very large burst from one tenant can therefore slow down the others.
- The worker handles one event at a time. That is enough here, but a large service would need more.
