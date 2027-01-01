# Usage Metering & Billing Engine

A backend service for a company that sells software by subscription. For each customer it answers three questions: how much have they used, what does it cost, and have they reached their limit?

It counts each request once, even when it is sent twice. It stops a customer exactly at their limit and says why. It works out the cost in whole numbers, and it learns from Stripe who has paid. Stripe runs in test mode and the AI is simulated, so no real money moves.

- [docs/DESIGN.md](docs/DESIGN.md) has the reasons behind it.
- [EVIDENCE.md](EVIDENCE.md) has the proof that it works.
- [docs/DEMO.md](docs/DEMO.md) shows the main parts in 6 minutes.

## Architecture

```
 Customer's program                  Customer's browser
         |                                    |
         | API key                            | pays on Stripe's page
         v                                    v
+----------------------+   signed   +----------------------+
| HTTP     src/http    |   webhook  |        Stripe        |
| routes, API key,     |<-----------|     (test mode)      |
| input, status codes  |            +----------------------+
+----------------------+                       ^
         |                                     |
         v                                     |
+----------------------+   +----------------+  |
| Logic    src/logic   |   | Workers        |  |
| limits, periods,     |<--| src/worker.ts  |  |
| cost, plan changes   |   | no request     |  |
+----------------------+   | waits for them |  |
         |                 +----------------+  |
         v                                     |
+----------------------+                       |
| Data     src/data    |-----------------------+
| SQL, Stripe, email   |----> PostgreSQL
|                      |----> Mail server
+----------------------+
```

There are three paths through it:

- **Recording usage:** `POST /generate` locks the customer, looks for the idempotency key, checks the payment and the limit, and saves one usage event with its prices. All of that is one database transaction.
- **Reading usage:** `GET /usage` adds up the saved events. There is no separate counter that could be wrong.
- **Changing the plan:** Stripe's webhook only says that something has changed. A worker then asks Stripe what the customer has now, and copies that. The same code runs once a night, in case a message got lost.

The logic knows nothing about Express, SQL or Stripe, so each of them can be swapped without touching the rules.

## Run it

You need Git and Docker, and nothing else.

```
git clone https://github.com/amiya-09/flyrank-capstone-metering-billing.git
cd flyrank-capstone-metering-billing
docker compose up --build
```

This starts PostgreSQL and a test inbox for emails, waits until the database is ready, and then starts the app on http://localhost:3000. To check it, open a second terminal in the same folder:

```
curl http://localhost:3000/health
```

It answers `{"status":"ok"}`.

The app creates its own tables when it starts. To add the demo data, run this in the second terminal:

```
docker compose run --rm --build seed
```

It adds three customers on the Free plan and prints an API key for each. One of them, Copper Lane Bakery, has already used 998 of 1,000 calls, so the limit is easy to see. Copy the keys, because they are shown only once. If you lose them, run the command again: you get new keys, and the old ones stop working.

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

Free allows 1,000 calls and 100,000 tokens a month. Send the request above with the API key of Copper Lane Bakery, and use a new idempotency key each time. Calls 999 and 1,000 get a `200`. The next one gets a `429`:

```
{"error":{"code":"quota_exceeded","message":"You have used 1,000 of 1,000 API calls on the Free plan. Your limit resets on 1 February 2027 at 00:00 UTC. Upgrading to Pro gives you 10,000."}}
```

The token limit works in the same way. A request is allowed if all of its tokens still fit, and refused if they don't.

A refused request saves nothing, so its key can be used again later. The `Retry-After` header says how many seconds are left until the limit resets.

A `402` means something else: the last payment for Pro failed. Stripe tells the app about that through the webhook.

## Get warned before the limit

A customer gets an email when they have used 80% of their calls or tokens, and another one at 100%. After the steps above, open the test inbox at http://localhost:8025. Within about 5 seconds it has both emails for Copper Lane Bakery.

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

After three requests like the first one, each with its own key, a Free customer who started at 0 gets this:

```
{
  "plan": "free",
  "status": "active",
  "period": { "startsAt": "2027-01-01T00:00:00.000Z", "endsAt": "2027-02-01T00:00:00.000Z" },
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

## Where things are

Only `src/data/stripe-payments.ts` talks to Stripe, and `src/data/stripe-webhooks.ts` checks its signatures. Only `src/data/smtp-mailer.ts` sends email. The tests use stand-ins, so they need no Stripe key and no mail server.

The diagram at the top shows the layers. `src/app.ts` connects them, and `src/server.ts` starts the app and the workers.

The tables are in `migrations`, as numbered SQL files. At startup the app runs the files that the database hasn't seen yet. To change a table later, I add a new file and never edit an old one.

## Known limits

- The caller sends the token counts, because the AI is simulated. A real service would measure them itself.
- There are no charges above the limit and no invoices. At the limit, requests stop.
- `GET /usage` shows the last 12 earlier periods. Older ones stay in the database, but no address shows them.
- A price change needs a new version of the app, because the prices are in the code.
- Messages that Stripe sends while the Stripe CLI is not running don't reach the app. The plan is then only corrected in the next nightly check.
- The saved Stripe customer belongs to one Stripe account. If you switch to a key from another account, run `docker compose down -v` first.
- There is no way to sign up. The only customers are the three from the demo data, and their email addresses are made up.
- A customer can't switch the usage alerts off or change the 80%.
- In rare cases the same alert arrives twice, for example when the app is stopped just after sending it. I chose that over losing one.
- The test inbox is empty again after a restart.
- PostgreSQL has no port on your computer, so it can't clash with another database there. To look inside, run `docker compose exec db psql -U billing billing`.
