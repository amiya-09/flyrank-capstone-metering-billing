# The demo, in 6 minutes

I follow one customer, Copper Lane Bakery. They reach their Free limit, pay for Pro, and go on with the request that was refused. On the way I retry a request, send a fake message and repeat a real one.

The commands are for the terminal on a Mac or on Linux.

## Set up once

1. Get the code:

   ```
   git clone https://github.com/amiya-09/flyrank-capstone-metering-billing.git
   cd flyrank-capstone-metering-billing
   cp .env.example .env
   ```

2. Open `.env` in an editor. Set `STRIPE_SECRET_KEY` to the secret key from [Stripe's test mode](https://dashboard.stripe.com/test/apikeys), which starts with `sk_test_`.
3. Get the secret for the webhook, and set it as `STRIPE_WEBHOOK_SECRET` in the same file:

   ```
   docker compose run --rm --no-deps stripe listen --print-secret
   ```

`.env` holds secrets, so I never open it while I share my screen.

## Before each run

Every run needs a new database, because the customer can reach the limit only once a month. The first command deletes the old one.

**Terminal 1** runs the app, and I leave it visible:

```
docker compose --profile stripe down -v
docker compose --profile stripe up --build
```

I wait for `Listening on port 3000` and for the Stripe CLI to say `Ready!`. The `Ready!` line shows the webhook secret, so I clear the window before I share my screen. On a Mac that is Cmd+K.

**Terminal 2**, in the same folder, adds the demo customers:

```
docker compose run --rm --build seed
```

I copy the key of Copper Lane Bakery, put it in the first line, and paste all of this into terminal 2. It makes two short commands, so I don't have to type long ones in front of people:

```
KEY=mk_paste_the_key_here

call() {
  curl -i -X POST http://localhost:3000/generate \
    -H "Authorization: Bearer $KEY" \
    -H "Idempotency-Key: $1" \
    -H "Content-Type: application/json" \
    -d '{"inputTokens":1000,"cachedInputTokens":2000,"outputTokens":500,"reasoningTokens":300}'
  echo
}

usage() {
  curl http://localhost:3000/usage -H "Authorization: Bearer $KEY"
  echo
}
```

Then I check the start with `usage`. It must say `"used":998`.

## 1. The limit (1 minute)

```
call order-1
call order-2
call order-3
```

The first two are calls 999 and 1,000, and both get a `200`. The third gets a `429`, with the reason and the date of the reset.

> Call 1,000 is allowed and call 1,001 is not. Checking the limit and saving the usage happen under one lock, so two calls at the same moment can't both take the last place.

## 2. The retry (1 minute)

```
call order-2
docker compose exec db psql -U billing billing -c "SELECT idempotency_key, count(*) FROM usage_events WHERE idempotency_key LIKE 'order%' GROUP BY 1 ORDER BY 1"
```

The answer is a `200` with the same event ID as before and the header `Idempotent-Replayed: true`. The table has one row each for `order-1` and `order-2`, and none for `order-3`.

> The customer is at the limit, but the retry still gets its answer, because I look for the key before I check the limit. The refused request saved nothing.

## 3. The upgrade (1.5 minutes)

```
open "$(curl -s -X POST http://localhost:3000/checkout -H "Authorization: Bearer $KEY" | cut -d '"' -f 4)"
```

On Linux it is `xdg-open` and not `open`. I pay with the card `4242 4242 4242 4242`, any date in the future and any CVC. Terminal 1 then shows the message from Stripe and the line `is done: checkout.session.completed`.

```
usage
call order-3
```

The plan is now `pro` with a limit of 10,000, and the old usage is in `earlierPeriods`. The request that was refused now gets a `200`, with the same key.

> The thank-you page changes nothing, because anyone can open it. The plan changes only when Stripe itself confirms the payment.

## 4. A fake message and a repeated one (1 minute)

First a fake one that says the customer has cancelled:

```
curl -i -X POST http://localhost:3000/webhooks/stripe -H "Stripe-Signature: t=1,v1=fake" -d '{"type":"customer.subscription.deleted"}'
```

It gets a `400`, and nothing is saved.

Then the real one again. The first line looks up its ID, and the second asks Stripe to send it once more:

```
EVT=$(docker compose exec -T db psql -U billing billing -Atc "SELECT id FROM stripe_events WHERE type = 'checkout.session.completed'")
docker compose exec stripe stripe events resend "$EVT" > /dev/null
docker compose --profile stripe logs app stripe | grep "$EVT"
docker compose exec db psql -U billing billing -c "SELECT id, type, status, attempts FROM stripe_events"
```

The log shows that the message arrived twice and got a `200` both times. There is only one `is done` line, and the table still has one row with one attempt.

> Stripe may send a message twice. If I handled it twice, the usage could start at 0 again and the customer would get a second allowance.

## 5. Usage and cost (1 minute)

```
usage
docker compose run --rm --build test npx vitest run tests/cost.test.ts --reporter=verbose
```

The numbers can be checked by hand, in micro-dollars:

| Period | Calls | Cost |
| --- | --- | --- |
| Free | 998 from the demo data at 1,250, and 2 of mine at 12,000 | 1,247,500 + 24,000 = 1,271,500, or about $1.27 |
| Pro | 1 of mine at 12,000 | 12,000, or about $0.01 |

> The expected costs in these tests are numbers I worked out by hand. If someone changes a price by accident, they fail.

## 6. The last sentence

> Usage, money and customer access stay correct under retries, failures and real-world conditions.

## If there is time

- **The emails:** http://localhost:8025 has one for 80% and one for 100% of the calls.
- **Stripe is down:** without a connection to Stripe, `POST /checkout` answers `503`, and `call` still works.
- **A lost message:** the README shows how the nightly check finds a payment that no message told me about.

## If something goes wrong

- **The plan stays on Free after paying.** Terminal 1 shows why. If no message arrived, this makes the nightly check run now, and that is worth showing too:

  ```
  docker compose exec db psql -U billing billing -c "UPDATE tenants SET next_stripe_check_at = now()"
  ```

- **`usage` answers `401`.** The key is wrong, or the demo data was added again and the old key stopped working.
- **`call order-1` already gets a `429`.** The database is from an earlier run. I start again with "Before each run".
