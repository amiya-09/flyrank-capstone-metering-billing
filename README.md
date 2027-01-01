# Usage Metering & Billing Engine

A backend service for a company that sells software by subscription. For each customer it answers three questions: how much have they used, what does it cost, and have they reached their limit?

**Where it stands:** I am building this in small pieces. The app, the demo customers, the API keys, the metering, the limits, the pricing, the monthly totals, the Stripe payment page, the webhook that moves a paying customer to Pro, the emails near a limit and the nightly check with Stripe work. The final checks come next. The full plan is in [docs/DESIGN.md](docs/DESIGN.md).

## Run it

You need Docker, and nothing else.

```
docker compose up --build
```

This starts PostgreSQL and a test inbox for emails, waits until the database is ready, and then starts the app on http://localhost:3000. To check it, open a second terminal:

```
curl http://localhost:3000/health
```

It answers `{"status":"ok"}`.

The app creates its own tables when it starts. To add the demo data, run this in the second terminal:

```
docker compose run --rm --build seed
```

It adds two customers on the Free plan and prints an API key for each. Copy the keys, because they are shown only once. If you lose them, run the command again: you get new keys, and the old ones stop working.

Every address needs a key, except `/health`, the page after a payment and the webhook for Stripe. A missing or wrong one gets a `401`.

## Record some usage

`POST /generate` is the paid action. The AI is simulated, so you send the token counts yourself:

```
curl -i -X POST http://localhost:3000/generate \
  -H "Authorization: Bearer <api key>" \
  -H "Idempotency-Key: order-1" \
  -H "Content-Type: application/json" \
  -d '{"inputTokens":1000,"cachedInputTokens":2000,"outputTokens":500,"reasoningTokens":300}'
```

Run it a second time without changing anything. You get the same answer and an extra header, `Idempotent-Replayed: true`, and nothing new is counted. That is what makes a retry safe.

Change a number but keep the key, and you get a `409`. A new request needs a new key.

If port 3000 is already taken, copy `.env.example` to `.env` and change `PORT`. The test inbox uses port 8025, and `MAIL_PORT` changes that. Everything has a default, except the two Stripe values for upgrading to Pro.

To stop, press Ctrl+C. To also delete the database, run `docker compose down -v`.

## Reach the limit

Free allows 1,000 calls and 100,000 tokens a month. The quickest way to see a limit is with tokens. Send the request above with a new key and `"inputTokens":90000`, and then once more with another new key. The second one gets a `429`:

```
{"error":{"code":"quota_exceeded","message":"This request needs 92,800 AI tokens, and you have used 96,600 of 100,000 on the Free plan. ..."}}
```

A refused request saves nothing, so its key can be used again later. The `Retry-After` header says how many seconds are left until the limit resets.

A `402` means something else: the last payment for Pro failed. Stripe tells the app about that through the webhook.

## Get warned before the limit

A customer gets an email when they have used 80% of their calls or tokens, and another one at 100%. After the steps above, open the test inbox at http://localhost:8025. Within about 5 seconds there is an email that says "You have used at least 80% of your AI tokens".

To get the one for 100%, send a request that uses up exactly what is left. After the steps above that is 3,400 tokens:

```
curl -i -X POST http://localhost:3000/generate \
  -H "Authorization: Bearer <api key>" \
  -H "Idempotency-Key: last-one" \
  -H "Content-Type: application/json" \
  -d '{"inputTokens":3400,"cachedInputTokens":0,"outputTokens":0,"reasoningTokens":0}'
```

Each email is sent once per usage period, however many requests follow. If one request jumps over 80% straight to 100%, only the second email is sent. A refused request sends none, because it already gets a `429`.

The inbox is [Mailpit](https://mailpit.axllent.org). It catches every email, so nothing leaves your computer. To send them to real people, set `SMTP_URL` and `MAIL_FROM` in `.env`.

If the mail server is down, the app tries again on the same schedule as for Stripe's messages below. An alert is skipped if its period is over by then.

## What a request costs

The answer to `POST /generate` ends with the cost, in micro-dollars. 1 dollar is 1,000,000, so `"costMicros": 12000` is $0.012. This is how the request above gets there:

| Part | Price | Micro-dollars |
| --- | --- | --- |
| 1 call | $0.001 each | 1,000 |
| 1,000 input tokens | $2 per million | 2,000 |
| 2,000 cached input tokens | $0.50 per million | 1,000 |
| 500 output tokens | $10 per million | 5,000 |
| 300 reasoning tokens | $10 per million, the same as output | 3,000 |

`totalTokens` is only for the limit. The cost never uses it, because each type has its own price.

The prices are made up, and they live in `src/logic/prices.ts`. Each event is saved with the prices of that moment. If I change one, it counts for new requests only, and old usage keeps its cost.

## See usage and cost for the month

```
curl http://localhost:3000/usage -H "Authorization: Bearer <api key>"
```

After three requests like the one above, each with its own key, a Free customer gets this:

```
{
  "plan": "free",
  "status": "active",
  "period": { "startsAt": "2026-12-01T00:00:00.000Z", "endsAt": "2027-01-01T00:00:00.000Z" },
  "apiCalls": { "used": 3, "limit": 1000, "remaining": 997 },
  "tokens": { "used": 11400, "limit": 100000, "remaining": 88600 },
  "costMicros": 36000,
  "earlierPeriods": []
}
```

On Free, a period is the calendar month in UTC. When a new month starts, the numbers go back to 0 and the old month moves to `earlierPeriods`, with its usage and its cost. The list shows the last 12 periods in which anything was used.

`costMicros` is the cost of the usage. The price of the plan is not part of it. The total is rounded once, so it can be slightly less than the costs of the single requests added together.

## Upgrade to Pro

This needs a free [Stripe account](https://dashboard.stripe.com/register), without a credit card. No real money moves.

1. Copy `.env.example` to `.env`.
2. Copy the secret key from [Stripe's test mode](https://dashboard.stripe.com/test/apikeys) and set it as `STRIPE_SECRET_KEY`. It starts with `sk_test_`. The app refuses to start with a live key.
3. Get the secret that Stripe signs its messages with, and set it as `STRIPE_WEBHOOK_SECRET`. It starts with `whsec_`, and it stays the same the next time:

   ```
   docker compose run --rm --no-deps stripe listen --print-secret
   ```

4. Stop the app and start it again, this time together with the Stripe CLI:

   ```
   docker compose --profile stripe up --build
   ```

Stripe can't reach an app on your own computer. The Stripe CLI fetches the messages from Stripe and passes them on to the app. You don't have to install it, because it runs in Docker too.

Then ask for a payment page:

```
curl -X POST http://localhost:3000/checkout -H "Authorization: Bearer <api key>"
```

Open the `url` from the answer in a browser. Pay with the card `4242 4242 4242 4242`, any date in the future and any CVC.

Ask again before you pay, and you get the same page. Ask again after you have paid, and you get a `409`. That is what stops a customer from paying twice.

A few seconds after the payment, `GET /usage` says Pro, with a new period that starts at 0. The Free usage has moved to `earlierPeriods`. In the first terminal you can see the message arrive:

```
Stripe message evt_... for customer cus_... is done: checkout.session.completed
```

The page that says thank you changes nothing. A plan changes only when Stripe itself confirms it, through a signed message or in the nightly check below.

To see the way back, cancel the subscription in [Stripe's test mode](https://dashboard.stripe.com/test/subscriptions), and choose to cancel it immediately. The customer is on Free again.

Without a Stripe key, or when Stripe can't be reached, `POST /checkout` answers `503`. Everything else keeps working.

## When a message from Stripe can't be handled

The app saves each message first and then works on it in the background. If that fails, for example because Stripe is down, it tries again: 4 times in about 20 minutes, and then once an hour for 3 days. It writes a line that starts with `ALERT` after the fifth failed try, and another one if it gives up.

This shows the messages that are waiting or were given up:

```
docker compose exec db psql -U billing billing -c "SELECT id, stripe_customer_id, status, attempts, last_error FROM stripe_events WHERE status <> 'done'"
```

Once the cause is fixed, this starts the ones that were given up again:

```
docker compose exec db psql -U billing billing -c "UPDATE stripe_events SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE status = 'failed'"
```

## When a message from Stripe never arrives

Every night at 03:00 UTC the app asks Stripe which subscription each customer has, and compares that with its own database. If something is different, a message got lost. The app corrects the plan and writes an `ALERT` line:

```
ALERT: Stripe check for Blue Kettle Studio: I had Free, but Stripe says Pro (active, 2026-12-30 to 2027-01-30). I corrected it. A message from Stripe seems to be lost.
```

If the app was off at 03:00, it checks when it starts again. If Stripe can't be reached, the plan stays as it is and the app tries again later. Only customers who have asked for a payment page are checked, because Stripe doesn't know the others.

You don't have to wait for the night. This makes every check due now, and the app starts within about 5 seconds:

```
docker compose exec db psql -U billing billing -c "UPDATE tenants SET next_stripe_check_at = now()"
```

To see it correct a plan, start the app without the Stripe CLI, with `docker compose up --build`. Ask for a payment page, pay, and then run the command above. No message can arrive, but the customer still moves to Pro.

## Run the tests

```
docker compose run --rm --build test
```

The tests use a real PostgreSQL, in a database of their own.

## How it is built

```
HTTP       src/http     routes, API key check, input checks, status codes
  |
Logic      src/logic    the rules. Knows nothing about Express or SQL
  |
Data       src/data     PostgreSQL and Stripe

Workers    src/worker.ts   run the same logic outside of a request: one for the messages from Stripe
                           and the nightly check, one for the usage alerts
```

Only `src/data/stripe-payments.ts` talks to Stripe, and `src/data/stripe-webhooks.ts` checks its signatures. Only `src/data/smtp-mailer.ts` sends email. The tests use stand-ins, so they need no Stripe key and no mail server.

`src/app.ts` connects the three layers, and `src/server.ts` starts the app and the workers.

The tables are in `migrations`, as numbered SQL files. At startup the app runs the files that the database hasn't seen yet. To change a table later, I add a new file and never edit an old one.

## Known limits

- `GET /usage` shows the last 12 earlier periods. Older ones stay in the database, but no address shows them.
- A price change needs a new version of the app, because the prices are in the code.
- Messages that Stripe sends while the Stripe CLI is not running don't reach the app. The plan is then only corrected in the next nightly check.
- The saved Stripe customer belongs to one Stripe account. If you switch to a key from another account, run `docker compose down -v` first.
- There is no way to sign up. The only customers are the two from the demo data, and their email addresses are made up.
- A customer can't switch the usage alerts off or change the 80%.
- In rare cases the same alert arrives twice, for example when the app is stopped just after sending it. I chose that over losing one.
- The test inbox is empty again after a restart.
- PostgreSQL has no port on your computer, so it can't clash with another database there. To look inside, run `docker compose exec db psql -U billing billing`.
