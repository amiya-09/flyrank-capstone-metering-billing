# Design: Usage Metering & Billing Engine

## The problem

A company sells software by subscription. For each customer it needs to know three things: how much they have used, what that costs, and whether they have reached their limit. The hard part is staying correct when things go wrong. A request gets sent twice, a webhook arrives late, or two calls land at the same moment when only one is left.

My service answers those three questions, and it learns from Stripe who is on which plan. It has two plans, two usage types (API calls and AI tokens) and one pretend paid action. There is no real AI and no real money.

## Three rules everything follows

1. **One key, one usage event.** A retry never counts twice.
2. **The limit is exact.** Call 1,000 of 1,000 is allowed, and call 1,001 is refused.
3. **Stripe holds the truth about payments.** My database changes a plan only when Stripe itself confirms it: after a verified webhook, or when my nightly check asks Stripe. It never does so because a browser reached a success page.

## Layers

```
HTTP       routes, API key check, input checks, status codes
  |
Logic      metering, quota, pricing, periods, subscription sync
  |
Data       SQL queries              Stripe gateway   the only code that calls Stripe
                                    Mailer           the only code that sends email

Workers    run the same logic outside the request: one for saved Stripe events and the nightly
           check, one for usage alerts
```

The logic layer knows nothing about Express, SQL or the Stripe library. It also gets the current time passed in, so I can test month ends without waiting for one.

## Tables

IDs, `created_at` and similar columns are left out. All times are UTC. Money is a whole number of micro-dollars, where 1 dollar is 1,000,000.

| Table | What it holds | Rules the database enforces |
| --- | --- | --- |
| `tenants` | Name, `email`, `stripe_customer_id`, `next_stripe_check_at`, `stripe_check_failures`, `stripe_check_error` | One tenant per Stripe customer. Everyone has an email address |
| `api_keys` | `tenant_id`, `key_hash`, `revoked_at` | Hash is unique. The real key is never stored |
| `plans` | `free` or `pro`, call limit, token limit, monthly price | Limits are above zero |
| `subscriptions` | `tenant_id`, `plan_id`, `status`, `stripe_subscription_id`, period start and end from Stripe | One row per tenant. Free tenants have one too. Pro is only possible with a Stripe subscription |
| `usage_periods` | `tenant_id`, `plan_id`, `starts_at`, `ends_at`, `closed_at` | Only one open period per tenant. The same period can't be created twice |
| `usage_events` | `tenant_id`, `period_id`, `idempotency_key`, `request_hash`, four token counts, four prices, `response` | `(tenant_id, idempotency_key)` is unique. Counts and prices can't be negative. The period must belong to the same tenant |
| `usage_alerts` | `tenant_id`, `period_id`, calls or tokens, 80 or 100, used and limit at that moment, `status`, `attempts`, `next_attempt_at`, `last_error` | The same alert can't be saved twice in one period. The period must belong to the same tenant |
| `stripe_events` | Stripe's event ID, type, customer ID, `status`, `attempts`, `next_attempt_at`, `last_error` | Event ID is unique |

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

Returns the URL of a Stripe Checkout page where the customer pays for Pro, as `{ "url": "https://checkout.stripe.com/..." }`. It needs no body. It changes nothing in the plan.

A customer who already has a subscription gets `409`. A customer who asks again while their page is still open gets the same page. The section on idempotency says how.

The $29 comes from the `plans` table, so there is nothing to set up by hand in Stripe. Only cards are accepted, because they are paid at once.

### `GET /checkout/success`

The page Stripe sends the browser to after a payment. It needs no key, because a browser has none. Anyone can open it, so it proves nothing and changes nothing.

### `POST /webhooks/stripe`

Checks Stripe's signature, saves the event and answers `200`. The worker does the rest. It needs no API key, because the signature proves who is calling. The answer says what happened to the message: `{ "result": "saved" }`, `"duplicate"` or `"ignored"`.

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
| `503` | The database or Stripe can't be reached, or no Stripe key or webhook secret is set. It is safe to send the request again, for `/generate` with the same key |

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

### Checkout

A customer can double-click, or pay and ask again before the webhook arrives. My database says Free in both cases, so it can't stop a second payment. I ask Stripe instead:

1. My database says Pro: `409`, without asking Stripe.
2. No Stripe customer yet: make one and save its ID, before anyone can pay. The webhook needs it to find the tenant.
3. Look up the customer's last Checkout page.
4. Ask whether the customer has a subscription. If one is running, or could still start: `409`.
5. The last page is still open: return it.
6. Otherwise make a new page. It expires after 24 hours.

**The order of 3 and 4 matters.** If the page is paid between the two, step 4 finds the subscription. The other way round, I could see no subscription and then a page that is no longer open, and make a second one.

**Two requests at once** see the same last page. The idempotency key I send to Stripe is built from the customer and that last page, so Stripe gives both the same new page. I don't lock the tenant for this, because the lock would also stop their billable requests while I wait for Stripe.

Two first requests at once can each make a Stripe customer. Only the first one saved is kept and used. The other stays empty in Stripe and can never be charged.

### Stripe webhooks

I listen for `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`. Any other type gets a `200` and is ignored.

Stripe can send an event twice, and it doesn't promise the right order. So I use the webhook as a signal that something changed, and then ask Stripe for the current state.

1. Check the signature on the raw body. Fake, or older than 5 minutes: `400`, and nothing is saved.
2. Save the event ID. If it is already there, answer `200` and stop.
3. The worker takes one event at a time. It finds the tenant by the Stripe customer ID I saved at Checkout, and asks Stripe which subscriptions this customer has now. If I don't know the customer, it ignores the event.
4. In one transaction it locks the tenant, updates the plan, opens a new period if the plan or the Stripe dates changed, and marks the event as done.

If the worker crashes, either everything in step 4 was saved or nothing was. Running it again finds the period that is already there, so usage isn't reset.

**Why I ask for all subscriptions of the customer.** My first plan was to fetch only the one in the message. Then a message about an old subscription needs a rule of its own, so that it can't end the current one. Asking what the customer has now gives the right answer for any message, in any order.

**One worker at a time.** The worker runs inside the app, so there is one thing to start. If two copies of the app run, a lock in the database lets only one of them work. Otherwise a slow copy could save an old answer from Stripe over a newer one. The tenant is locked only after Stripe has answered, so billable requests don't wait for Stripe.

**When a step fails.** I have already answered `200`, so Stripe won't send the message again. I have to try again myself, because this customer may have paid:

| Try | Wait before it | What happens if it fails |
| --- | --- | --- |
| 1 | None | |
| 2 to 5 | 10 seconds, 1 minute, 5 minutes, 15 minutes | After try 5 it logs an alert and goes on |
| 6 to 77 | 1 hour each, for 3 days | After the last one it logs an alert and marks the event as failed |

Three days is also how long Stripe tries to deliver a live message. If the database is away, that doesn't count as a try.

| Stripe says | What I do |
| --- | --- |
| `active` | Pro |
| `past_due` or `unpaid` | Stay on Pro, but billable requests get `402` |
| `canceled` | Back to Free, with a new period |
| `incomplete` or `incomplete_expired` | Nothing. The first payment never went through |

"Nothing" and "back to Free" are the same rule: a customer without a running subscription is on Free, and a customer who is already there keeps their period. So a message about an old subscription can't end the current one either.

## The nightly check

A message from Stripe can get lost. My app can be down for longer than Stripe keeps trying, or I can give up on a message after 3 days. Then a customer who paid stays on Free, or one who cancelled keeps Pro, and nothing looks broken. So I also ask Stripe myself, once a night. This is called reconciliation.

1. At 03:00 UTC every customer with a Stripe ID is due. That includes the ones on Free, because a missed upgrade looks like Free.
2. The worker takes one customer at a time and asks Stripe which subscriptions they have now.
3. In one transaction it locks the tenant, compares the answer with my database, corrects what is different, and sets the next check to 03:00 of the next night.

**It uses the same code as a webhook.** That code copies what Stripe says now, so a second run finds nothing to change. Usage is never reset by a check.

**It fixes the plan and logs an alert.** Only logging it would be safer against a bug in the job, but then a customer who has paid waits until I read the log. The alert matters too. Without it, the nightly fix would hide that messages are getting lost.

**No alert if the message is already here.** If a saved message for this customer is still waiting for its next try, the plan is fixed but nothing was lost.

**Each customer has their own next check time.** There is no list of finished nights to keep. If the app was off at 03:00, the customers are still due when it starts again. If it stops halfway, it goes on with the ones that are left.

**An error is never read as "no subscription".** If Stripe is down or refuses the question, the plan stays as it is. That customer is tried again with the same waits as for Stripe's messages, and the others are still checked. After the last try I don't give up for good: the next night is a fresh start.

**The same worker does both jobs.** Messages from Stripe always go first, so a customer who has just paid doesn't wait for the check to get through everyone. It also means that both jobs are under the same database lock, so an old answer from Stripe can't replace a newer one.

I also looked at asking Stripe for the messages it couldn't deliver. That leaves out the ones I received and then gave up on, and Stripe only keeps them for 30 days.

## Usage alerts

A customer should hear about their limit before a request is refused. So they get an email at 80% and at 100% of their calls, and the same for their tokens.

1. When a billable request is recorded, I check what is used now. If that is 80% or more, I save an alert in the same transaction as the usage. So there is never an alert for usage that wasn't recorded, and none is forgotten.
2. A second worker sends the email. The request doesn't wait for it, and a mail server that is down can't make a billable request fail.
3. If sending fails, the worker tries again with the same waits as for Stripe's messages.

**Once per period.** The database refuses a second alert for the same period, the same kind of usage and the same percentage. A new month or a change of plan is a new period, so the alerts start fresh.

**Only the highest one.** If one large request takes a customer from 70% to 100%, only the 100% alert is saved. Two emails at the same moment would say the same thing twice.

**I look at the total, not at the step.** The rule is "the usage is at 80% or more and there is no alert yet", and not "this request crossed 80%". So a customer who was already at 85% before this feature existed gets the alert on their next request.

**A refused request sends no alert.** It already gets a `429`. A customer who is stuck at 98% of their tokens, because every request is too large, has had the 80% alert and never gets the 100% one.

**An alert that is too late is skipped.** If the email could not be sent before the period ended or the plan changed, it would be wrong by then.

**An email can arrive twice, but it is never lost.** If the app stops after the mail server has taken the email and before I have saved that, the next try sends it again. No database transaction can include a mail server, so I had to choose, and a second copy does less harm than none. Both copies have the same `Message-ID`.

**Two copies of the app** can send at the same time. Each one locks the alert it works on, and the other one skips a locked alert and takes the next.

**How it reaches the customer.** It is a real email over SMTP. In Docker, a test inbox called Mailpit catches all of them, so nothing leaves the computer. I also looked at a signed message to the customer's own server, which is the most work, and at a list in `GET /usage`, which notifies nobody.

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
- If Stripe answers with an error of its own while it makes a Checkout page, it repeats that answer for the same idempotency key, for at least 24 hours. That customer would then get a `503` for that long. I accept that, because a new key could mean two pages.
- The saved Stripe customer belongs to one Stripe account. After a switch to a key from another account, the database has to be reset.
- An event that was given up stays in the table as failed, and nobody tries it again by itself. The nightly check corrects the plan anyway. The README shows how to start the event again by hand.
- If a subscription changes in the same seconds in which its customer is checked, the check can be faster than the message. Then it logs an alert although nothing was lost.
- The nightly check asks Stripe once for each customer, one after the other. That is fine for thousands of customers, but a much larger service would read Stripe's whole list instead.
- While a worker waits for Stripe or for the mail server, it holds one of the app's ten database connections.
- Every tenant has one email address, and there is no way to change it or to switch the alerts off.
- A customer who moves to Pro just before an alert is sent can still get the one for Free.
- If someone makes a second subscription for the same customer by hand in Stripe, I stay with the first one until it ends. The customer pays for both.
- The worker for Stripe handles one event at a time. That is enough here, but a large service would need more.
