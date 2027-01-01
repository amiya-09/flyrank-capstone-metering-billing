# Evidence

One proof for each box in the brief's Definition of Done. I tick a box only when its proof is pasted here.

## Metering

- [x] A billable action creates exactly one usage event, even when it is retried.
- [x] A test proves double-counting cannot happen.

### A retry counts once (piece 4)

I sent the same request twice with the key `order-1`. The second answer has the same event ID, and the header says that it is a repeat:

```
$ curl -i -X POST localhost:3000/generate -H "Authorization: Bearer $KEY" -H 'Idempotency-Key: order-1' -H 'Content-Type: application/json' -d "$BODY"
HTTP/1.1 200 OK
{"usage":{"apiCalls":1,"inputTokens":1000,"totalTokens":3800,"outputTokens":500,"reasoningTokens":300,"cachedInputTokens":2000},"eventId":"d8d10c1d-b0cd-4c6e-acfe-0a859c538421"}

$ (the same command again)
HTTP/1.1 200 OK
Idempotent-Replayed: true
{"usage":{"apiCalls":1,"inputTokens":1000,"totalTokens":3800,"outputTokens":500,"reasoningTokens":300,"cachedInputTokens":2000},"eventId":"d8d10c1d-b0cd-4c6e-acfe-0a859c538421"}

$ (the same key with another number in the body)
HTTP/1.1 409 Conflict
{"error":{"code":"idempotency_key_reused","message":"This idempotency key was already used for a different request. Use a new key for each new request."}}
```

Then I sent 50 copies at the same moment with the key `order-3`. All 50 got a `200` with the same event ID, and 49 of them were marked as repeats. The database has one event per key, and the other customer's `order-1` is separate:

```
        name        | idempotency_key | events
--------------------+-----------------+--------
 Blue Kettle Studio | order-1         |      1
 Northwind Books    | order-1         |      1
 Northwind Books    | order-3         |      1
```

### The tests that prove it (piece 4)

```
$ docker compose run --rm --build test
 ✓ tests/schema.test.ts (16 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/usage.test.ts (13 tests)
 ✓ tests/generate.test.ts (31 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/migrate.test.ts (4 tests)
 ✓ tests/config.test.ts (9 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  9 passed (9)
      Tests  98 passed (98)
```

The ones that matter most here:

- **50 copies at once** (`tests/generate.test.ts`): one event is saved, and every caller gets the same answer.
- **The connection breaks before the event is saved:** nothing is counted, and the retry is recorded.
- **The event is saved, but the confirmation gets lost:** the caller gets a `503`, and the retry finds the saved event.
- **A January request retried in February** (`tests/usage.test.ts`): it still counts only in January.

These tests do catch the mistake. When I took out both the lock and the unique rule in the database, the 50 copies saved 3 events and the test failed.

## Quotas

- [x] Usage is checked against the tenant's plan, and requests over the limit are rejected.
- [x] Responses carry the correct status codes (429 / 402) and a message explaining why.

### Call 1,000 is allowed and call 1,001 is not (piece 5)

I sent 999 calls for Northwind Books, who are on Free, and all 999 got a `200`. Then I sent these three:

```
$ curl -i ... -H 'Idempotency-Key: call-1000'
HTTP/1.1 200 OK
{"usage":{"apiCalls":1,"inputTokens":10,"totalTokens":38,"outputTokens":5,"reasoningTokens":3,"cachedInputTokens":20},"eventId":"bccc5a63-b971-4296-9c0b-01cbcaf28f56"}

$ curl -i ... -H 'Idempotency-Key: call-1001'
HTTP/1.1 429 Too Many Requests
Retry-After: 377307
{"error":{"code":"quota_exceeded","message":"You have used 1,000 of 1,000 API calls on the Free plan. Your limit resets on 1 January 2027 at 00:00 UTC. Upgrading to Pro gives you 10,000."}}

$ curl -i ... -H 'Idempotency-Key: call-1000'   (a retry, now that the limit is reached)
HTTP/1.1 200 OK
Idempotent-Replayed: true
{"usage":{"apiCalls":1,"inputTokens":10,"totalTokens":38,"outputTokens":5,"reasoningTokens":3,"cachedInputTokens":20},"eventId":"bccc5a63-b971-4296-9c0b-01cbcaf28f56"}
```

The database has exactly 1,000 calls for them. The refused one saved nothing.

### The token limit (piece 5)

Blue Kettle Studio had used 98,000 of 100,000 tokens. A request for 3,800 was refused. The same key then worked for a request of 2,000, which lands exactly on the limit:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 377307
{"error":{"code":"quota_exceeded","message":"This request needs 3,800 AI tokens, and you have used 98,000 of 100,000 on the Free plan. Your limit resets on 1 January 2027 at 00:00 UTC. Upgrading to Pro gives you 1,000,000."}}

HTTP/1.1 200 OK
{"usage":{"apiCalls":1,"inputTokens":2000,"totalTokens":2000,"outputTokens":0,"reasoningTokens":0,"cachedInputTokens":0},"eventId":"6cd8cd1e-f389-47a4-8ae5-eb665a640a98"}
```

A request for 100,001 tokens would not fit in any month, so it gets no `Retry-After`:

```
HTTP/1.1 429 Too Many Requests
{"error":{"code":"quota_exceeded","message":"This request needs 100,001 AI tokens, which is more than the Free plan's whole allowance of 100,000. Waiting won't help. Send a smaller request, or upgrade to Pro, which gives you 1,000,000."}}
```

### A failed payment gets a 402 (piece 5)

Stripe isn't connected yet, so I moved Northwind Books to Pro and set the failed payment by hand in the database. Then I sent the refused `call-1001` again, once before and once after I set the payment back to paid:

```
HTTP/1.1 402 Payment Required
{"error":{"code":"payment_failed","message":"The last payment for your Pro plan failed, so paid requests are on hold. Once the payment goes through, you can send this request again with the same key."}}

HTTP/1.1 200 OK
{"usage":{"apiCalls":1,"inputTokens":10,"totalTokens":38,"outputTokens":5,"reasoningTokens":3,"cachedInputTokens":20},"eventId":"c9770235-de7b-4779-9db1-44d3426111dd"}
```

### The limit is exact when calls arrive together (piece 5)

With one call left on Pro, I sent 50 different calls at the same moment. One got a `200` and 49 got a `429`.

### The tests that prove it (piece 5)

```
$ docker compose run --rm --build test
 ✓ tests/schema.test.ts (16 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/usage.test.ts (13 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/migrate.test.ts (4 tests)
 ✓ tests/config.test.ts (9 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  10 passed (10)
      Tests  133 passed (133)
```

`tests/limits.test.ts` checks just under, exactly at and just over both limits. `tests/generate.test.ts` checks the answers a customer sees, and sends 50 calls at once with 3 left. When I took out the lock, more than 3 of those 50 got through and the test failed.

## Cost calculation

- [x] Monthly usage rolls up into a cost figure per tenant.
- [x] AI token pricing handles cached input tokens, reasoning tokens and output pricing correctly.
- [x] Pricing constants are pinned and covered by tests.

### Each type of token has its own price (piece 6)

This is the example from the design doc. By hand it is 1,000 for the call, 2,000 for input, 1,000 for cached input, 5,000 for output and 3,000 for reasoning, so 12,000 micro-dollars or $0.012:

```
$ curl -i ... -H 'Idempotency-Key: order-1' -d '{"inputTokens":1000,"cachedInputTokens":2000,"outputTokens":500,"reasoningTokens":300}'
HTTP/1.1 200 OK
{"usage":{"apiCalls":1,"inputTokens":1000,"totalTokens":3800,"outputTokens":500,"reasoningTokens":300,"cachedInputTokens":2000},"eventId":"2e6c262b-7b44-424c-837b-626a7a540bab","costMicros":12000}
```

Then I sent one type at a time. Each cost includes 1,000 for the call. Cached input is cheaper than input, and reasoning costs the same as output:

| Tokens sent | `costMicros` |
| --- | --- |
| 2,000 input | 5000 |
| 2,000 cached input | 2000 |
| 300 output | 4000 |
| 300 reasoning | 4000 |

### A price change leaves old usage alone (piece 6)

I doubled the output price in a copy of the code and started that version on the same database. The retry of `order-1` still costs 12,000. The same request with a new key costs 20,000:

```
 idempotency_key | output_tokens | reasoning_tokens | output_price_micros | cost_micros
-----------------+---------------+------------------+---------------------+-------------
 order-1         |           500 |              300 |            10000000 | 12000
 order-2         |           500 |              300 |            20000000 | 20000
```

### The tests that prove it (piece 6)

```
$ docker compose run --rm --build test
 ✓ tests/schema.test.ts (20 tests)
 ✓ tests/usage.test.ts (15 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/migrate.test.ts (5 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/cost.test.ts (17 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/config.test.ts (9 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  11 passed (11)
      Tests  157 passed (157)
```

`tests/cost.test.ts` has the pinned tests: the price list itself, each type alone, the example above and the rounding. The expected costs are numbers I worked out by hand, so a changed price makes them fail. `tests/usage.test.ts` checks that a price change doesn't touch earlier events.

### Usage adds up to one figure per customer (piece 7)

I sent the example request three times with new keys, and repeated the last one. Each costs 12,000, so the total must be 36,000. The repeat is not in it:

```
$ curl -s localhost:3000/usage -H "Authorization: Bearer $KEY"
{"plan":"free","status":"active","period":{"startsAt":"2026-12-01T00:00:00.000Z","endsAt":"2027-01-01T00:00:00.000Z"},"apiCalls":{"used":3,"limit":1000,"remaining":997},"tokens":{"used":11400,"limit":100000,"remaining":88600},"costMicros":36000,"earlierPeriods":[]}
```

### An old month keeps its cost (piece 7)

I can't wait for a month to end, so I moved these three requests to November in the database. Then I doubled the output price in a copy of the code, and sent the same request once more. The new one costs 20,000, and November stays at 36,000:

```
{"plan":"free","status":"active","period":{"startsAt":"2026-12-01T00:00:00.000Z","endsAt":"2027-01-01T00:00:00.000Z"},"apiCalls":{"used":1,"limit":1000,"remaining":999},"tokens":{"used":3800,"limit":100000,"remaining":96200},"costMicros":20000,"earlierPeriods":[{"plan":"free","period":{"startsAt":"2026-11-01T00:00:00.000Z","endsAt":"2026-12-01T00:00:00.000Z"},"apiCalls":{"used":3},"tokens":{"used":11400},"costMicros":36000}]}
```

After that I went back to the normal price and sent one more. December now has one request at each price, 20,000 + 12,000:

```
"apiCalls":{"used":2,"limit":1000,"remaining":998},"tokens":{"used":7600,"limit":100000,"remaining":92400},"costMicros":32000
```

### The tests that prove it (piece 7)

```
$ docker compose run --rm --build test
 ✓ tests/usage-report.test.ts (17 tests)
 ✓ tests/schema.test.ts (20 tests)
 ✓ tests/usage.test.ts (15 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/cost.test.ts (20 tests)
 ✓ tests/migrate.test.ts (5 tests)
 ✓ tests/get-usage.test.ts (7 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/config.test.ts (9 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  13 passed (13)
      Tests  184 passed (184)
```

`tests/usage-report.test.ts` checks the sums, a price change in the middle of a month, the month end, the upgrade to Pro and the list of earlier periods. `tests/get-usage.test.ts` checks the answer a customer sees, also at the limit and after a failed payment. `tests/cost.test.ts` now also pins a total with two prices.

## Stripe integration

- [x] Subscription checkout works end to end in Stripe test mode.
- [x] Webhooks verify signatures, ignore duplicate events, and update the tenant's plan and status.

### One payment, all the way through (piece 10)

This is the whole path on my own Mac, with nothing done by hand in between: I paid on Stripe's page with the test card, and the Stripe CLI passed the message on to the app. Copper Lane Bakery was at the Free limit, and `order-3` had just been refused:

```
$ call order-3
HTTP/1.1 429 Too Many Requests
Retry-After: 2617243
{"error":{"code":"quota_exceeded","message":"You have used 1,000 of 1,000 API calls on the Free plan. Your limit resets on 1 February 2027 at 00:00 UTC. Upgrading to Pro gives you 10,000."}}

(I paid on Stripe's page)
stripe-1  | 2027-01-01 17:01:23   --> checkout.session.completed [evt_1Ut9Ch0eIQ37cXvBHiRDqrL7]
stripe-1  | 2027-01-01 17:01:23  <--  [200] POST http://app:3000/webhooks/stripe [evt_1Ut9Ch0eIQ37cXvBHiRDqrL7]
app-1     | Stripe message evt_1Ut9Ch0eIQ37cXvBHiRDqrL7 for customer cus_Vuz97jK3wyqUJP is done: checkout.session.completed
```

The customer is on Pro with the new limits, and the same `order-3` now works, with the same key. `call` and `usage` are the two short commands from `docs/DEMO.md`:

```
$ usage
{"plan":"pro","status":"active","period":{"startsAt":"2027-01-01T17:01:20.000Z","endsAt":"2027-02-01T17:01:20.000Z"},"apiCalls":{"used":0,"limit":10000,"remaining":10000},"tokens":{"used":0,"limit":1000000,"remaining":1000000},"costMicros":0,"earlierPeriods":[{"plan":"free","period":{"startsAt":"2027-01-01T00:00:00.000Z","endsAt":"2027-01-01T17:01:23.764Z"},"apiCalls":{"used":1000},"tokens":{"used":67480},"costMicros":1271500}]}

$ call order-3
HTTP/1.1 200 OK
{"usage":{"apiCalls":1,"inputTokens":1000,"totalTokens":3800,"outputTokens":500,"reasoningTokens":300,"cachedInputTokens":2000},"eventId":"787a9da8-a141-4ef2-8be6-1b29a1ef83b8","costMicros":12000}
```

Then I let Stripe send the same message again, with `stripe events resend`. It arrived and got a `200`, but it was worked on only once, and the usage is still 1:

```
stripe-1  | 2027-01-01 17:08:46   --> checkout.session.completed [evt_1Ut9Ch0eIQ37cXvBHiRDqrL7]
stripe-1  | 2027-01-01 17:08:46  <--  [200] POST http://app:3000/webhooks/stripe [evt_1Ut9Ch0eIQ37cXvBHiRDqrL7]

              id              |            type            | status | attempts 
------------------------------+----------------------------+--------+----------
 evt_1Ut9Ch0eIQ37cXvBHiRDqrL7 | checkout.session.completed | done   |        1

$ usage
{"plan":"pro", ... "apiCalls":{"used":1,"limit":10000,"remaining":9999},"tokens":{"used":3800,"limit":1000000,"remaining":996200},"costMicros":12000, ...
```

### A payment page for Pro (piece 8)

I started the app with a Stripe test key and asked for a payment page twice:

```
$ curl -s -w ' [%{http_code}]\n' -X POST localhost:3000/checkout -H "Authorization: Bearer $KEY"
{"url":"https://checkout.stripe.com/g/pay/cs_test_a0GzeV0P87XljQajm57IZ7XZI..."} [200]

$ (the same command again)
{"url":"https://checkout.stripe.com/g/pay/cs_test_a0GzeV0P87XljQajm57IZ7XZI..."} [200]
```

It is the same page. Ten requests at the same moment also all got this one. This is what Stripe says about it, with the price in cents:

```
open subscription 2900 usd livemode=False ['card'] Pro plan, every month
```

### Nobody can pay twice (piece 8)

I opened a payment page for Blue Kettle Studio in my browser and paid with the test card `4242 4242 4242 4242`. This is what Stripe says about the page and its subscription, with the price in cents:

```
page: complete, paid, 2900 usd, livemode=False
subscription: active
```

Then I asked for a payment page again with the same key. My database still says Free, because no webhook has arrived, but Stripe knows better:

```
$ curl -s -w ' [%{http_code}]\n' -X POST localhost:3000/checkout -H "Authorization: Bearer $KEY"
{"error":{"code":"already_subscribed","message":"You already have a Pro subscription, so there is nothing to pay."}} [409]

$ curl -s localhost:3000/usage -H "Authorization: Bearer $KEY"
{"plan":"free","status":"active",...
```

### The app works without Stripe, and refuses a live key (piece 8)

First without a key, then with a connection to Stripe that doesn't work, and then with a live key:

```
{"error":{"code":"payments_not_set_up","message":"Payments are not set up on this server, so upgrading is not possible."}} [503]

{"error":{"code":"payments_unavailable","message":"Stripe can't be reached, so there is no payment page. Please try again shortly."}} [503]
POST /generate at the same moment: [200]

Error: STRIPE_SECRET_KEY must be a test key, which starts with sk_test_ or rk_test_.
```

### The tests that prove it (piece 8)

```
$ docker compose run --rm --build test
 ✓ tests/usage-report.test.ts (17 tests)
 ✓ tests/checkout.test.ts (20 tests)
 ✓ tests/schema.test.ts (20 tests)
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/usage.test.ts (15 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/get-usage.test.ts (7 tests)
 ✓ tests/cost.test.ts (20 tests)
 ✓ tests/migrate.test.ts (5 tests)
 ✓ tests/stripe-payments.test.ts (27 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/config.test.ts (17 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  15 passed (15)
      Tests  239 passed (239)
```

`tests/checkout.test.ts` checks what a customer gets, with a stand-in for Stripe: asking twice, 20 requests at once, a payment in the middle of a request, and Stripe being down. `tests/stripe-payments.test.ts` checks what I send to Stripe and how I read its answers.

### Stripe's messages change the plan (piece 9)

This ran against Stripe's test mode. The subscription is the one I paid for in piece 8, and the message is the real `checkout.session.completed` that Stripe made for that payment. One part was done by hand: the message was fetched from Stripe, signed with the app's webhook secret and sent to the app, because Stripe can't reach the machine it ran on. The run without that is above, in "One payment, all the way through".

First the same message with a wrong signature, and then with the right one, while the app had no connection to Stripe. The message is saved, and the customer stays on Free:

```
{"error":{"code":"invalid_signature","message":"The signature is missing, wrong or too old, so this message was not accepted."}} [400]

{"result":"saved"} [200]
Stripe message evt_1UsFym0eIQ37cXvBt60FgmIj for customer cus_VtsYKO680NUX1M failed. Next try: 2026-12-30T16:17:58.144Z. Error: An error occurred with our connection to Stripe. Request was retried 1 times.
Stripe message evt_1UsFym0eIQ37cXvBt60FgmIj for customer cus_VtsYKO680NUX1M failed. Next try: 2026-12-30T16:18:58.688Z. Error: An error occurred with our connection to Stripe. Request was retried 1 times.
```

Then I stopped the app and started it again with a connection. Nobody sent the message again. The third try worked, and the one Free call is in the list of earlier periods. This is `GET /usage`, without the tokens and the cost:

```
Stripe message evt_1UsFym0eIQ37cXvBt60FgmIj for customer cus_VtsYKO680NUX1M is done: checkout.session.completed

{"plan": "pro", "status": "active", "period": {"startsAt": "2026-12-30T06:03:17.000Z", "endsAt": "2027-01-30T06:03:17.000Z"}, "apiCalls": {"used": 0, "limit": 10000, "remaining": 10000}}
earlier: free, until 2026-12-30T16:19:01.790Z, 1 call
```

### A repeated or late message changes nothing (piece 9)

Another customer moved to Pro with a test subscription and made 2 calls. Then the same message arrived again. The usage is still 2 and not 0:

```
{"result":"duplicate"} [200]
{"plan": "pro", "status": "active", ..., "apiCalls": {"used": 2, "limit": 10000, "remaining": 9998}}
```

Then I updated the subscription and cancelled it, but sent the two messages in the wrong order. The older one still says `active`, and the customer stays on Free:

```
(the end)          {"plan": "free", "status": "active", "period": {"startsAt": "2026-12-30T16:19:03.612Z", "endsAt": "2027-01-01T00:00:00.000Z"}, "apiCalls": {"used": 0, "limit": 1000, "remaining": 1000}}
(the older update) {"plan": "free", "status": "active", "period": {"startsAt": "2026-12-30T16:19:03.612Z", "endsAt": "2027-01-01T00:00:00.000Z"}, "apiCalls": {"used": 0, "limit": 1000, "remaining": 1000}}
```

### A renewal with a declined card (piece 9)

Stripe has a test clock, so I didn't have to wait a month. I moved it forward by 31 days with a card that gets declined. A new period starts, and `POST /generate` gets a `402`. Then I paid the open invoice with a good card and sent the same request again, with the same key:

```
{"plan": "pro", "status": "past_due", "period": {"startsAt": "2027-01-30T16:19:54.000Z", "endsAt": "2027-02-28T16:19:54.000Z"}, "apiCalls": {"used": 0, "limit": 10000, "remaining": 10000}}
{"error":{"code":"payment_failed","message":"The last payment for your Pro plan failed, so paid requests are on hold. Once the payment goes through, you can send this request again with the same key."}} [402]

(after paying)
{"usage":{"apiCalls":1,"inputTokens":1000,"totalTokens":3800,"outputTokens":500,"reasoningTokens":300,"cachedInputTokens":2000},"eventId":"44c783ce-d5be-4ff7-b507-4f537a88a00b","costMicros":12000} [200]
```

### The tests that prove it (piece 9)

```
$ docker compose run --rm --build test
 ✓ tests/usage-report.test.ts (17 tests)
 ✓ tests/stripe-events.test.ts (29 tests)
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/checkout.test.ts (20 tests)
 ✓ tests/schema.test.ts (20 tests)
 ✓ tests/usage.test.ts (15 tests)
 ✓ tests/stripe-payments.test.ts (30 tests)
 ✓ tests/webhooks.test.ts (19 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/cost.test.ts (20 tests)
 ✓ tests/get-usage.test.ts (7 tests)
 ✓ tests/migrate.test.ts (5 tests)
 ✓ tests/worker.test.ts (7 tests)
 ✓ tests/config.test.ts (19 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/upgrade.test.ts (1 test)
 ✓ tests/health.test.ts (4 tests)

 Test Files  19 passed (19)
      Tests  300 passed (300)
```

- `tests/webhooks.test.ts` sends fake, changed, old and repeated messages.
- `tests/stripe-events.test.ts` checks what each state at Stripe does to the plan and the usage, the waits between tries, and a crash at the very end.
- `tests/upgrade.test.ts` goes from Free to Pro and back with all parts connected.

## Data model, tests and documentation

- [x] The database includes tenants, plans, subscriptions and usage events, and customer data is isolated per tenant.
- [x] Tests cover duplicate usage, quota boundaries (at, just under, over), cost calculations, invalid webhooks and duplicate webhooks.
- [x] README, architecture diagram and setup instructions, and the submission files are present.

### The submission files, on a fresh copy (piece 10)

I cloned the repo into an empty folder, so nothing from my own copy could help. All five files are there, and the README starts with the architecture diagram:

```
$ ls README.md capstone.yaml EVIDENCE.md BUILDLOG.md .env.example
.env.example  BUILDLOG.md  EVIDENCE.md  README.md  capstone.yaml
```

Then I ran the three commands from `capstone.yaml`. The run command started the app, and this is the end of the other two:

```
$ docker compose run --rm --build seed
The demo customers are ready. Copy their API keys now, because they are shown only once.

  Northwind Books     mk_...
  Blue Kettle Studio  mk_...
  Copper Lane Bakery  mk_...

Copper Lane Bakery has used 998 of 1,000 calls on the Free plan.
Any older keys of these customers have stopped working.

$ docker compose run --rm --build test
 Test Files  25 passed (25)
      Tests  402 passed (402)
```

I also searched the whole git history for Stripe keys, webhook secrets and API keys. There are none, and `.env` was never committed.

### Where each kind of test is (piece 9)

All of them are in the run above, with 300 tests.

| What the brief asks for | Where |
| --- | --- |
| Duplicate usage | `tests/usage.test.ts` and `tests/generate.test.ts` |
| Quota at, just under and over the limit | `tests/limits.test.ts` |
| Cost calculations | `tests/cost.test.ts` and `tests/usage-report.test.ts` |
| Invalid webhooks | `tests/webhooks.test.ts`, seven kinds |
| Duplicate webhooks | `tests/webhooks.test.ts` and `tests/stripe-events.test.ts` |

### The tables (piece 3)

```
$ docker compose exec db psql -U billing billing -c '\dt'
 Schema |       Name        | Type  |  Owner  
--------+-------------------+-------+---------
 public | api_keys          | table | billing
 public | plans             | table | billing
 public | schema_migrations | table | billing
 public | stripe_events     | table | billing
 public | subscriptions     | table | billing
 public | tenants           | table | billing
 public | usage_events      | table | billing
 public | usage_periods     | table | billing
```

### Each customer sees only their own data (piece 7)

Northwind Books had used the service, and Blue Kettle Studio had not. I asked with Blue Kettle's key and put Northwind's ID in the address. The ID is ignored:

```
$ curl -s "localhost:3000/usage?tenantId=00000000-0000-4000-8000-000000000001" -H "Authorization: Bearer $BLUE_KETTLE_KEY"
{"plan":"free","status":"active","period":{"startsAt":"2026-12-01T00:00:00.000Z","endsAt":"2027-01-01T00:00:00.000Z"},"apiCalls":{"used":0,"limit":1000,"remaining":1000},"tokens":{"used":0,"limit":100000,"remaining":100000},"costMicros":0,"earlierPeriods":[]}
```

The tests check this at three levels, and all of them are in the run above:

- **Reading:** a customer sees only their own usage, now and in earlier periods (`tests/get-usage.test.ts`).
- **Writing:** a `tenantId` in the body is ignored, and two customers can use the same idempotency key (`tests/generate.test.ts`).
- **The database itself:** it refuses an event in another customer's period (`tests/schema.test.ts`).

## The brief's five checks in one run (piece 10)

These are the five acceptance probes from the brief, on the same fresh copy, with the demo customer who starts at 998 calls.

**Probes 1 and 2, a retry and the exact limit.** Calls 999 and 1,000 are allowed, and the next one is not. The retry of call 1,000 still gets its first answer, with the same event ID:

```
order-1  HTTP/1.1 200 OK                                        "eventId":"fd17bfe1-11bd-485f-babb-5e8b5dfbbc03"
order-2  HTTP/1.1 200 OK                                        "eventId":"d77ea028-caab-4b85-ab4e-919e5e1a3a4b"
order-3  HTTP/1.1 429 Too Many Requests
         {"error":{"code":"quota_exceeded","message":"You have used 1,000 of 1,000 API calls on the Free plan. Your limit resets on 1 February 2027 at 00:00 UTC. Upgrading to Pro gives you 10,000."}}
order-2  HTTP/1.1 200 OK   Idempotent-Replayed: true            "eventId":"d77ea028-caab-4b85-ab4e-919e5e1a3a4b"

 idempotency_key | count 
-----------------+-------
 order-1         |     1
 order-2         |     1
```

**Probe 3, the upgrade.** Here I made the subscription through Stripe's API and passed its message on by hand, because that machine couldn't open the payment page. The run with a real payment is in the part about Stripe. The customer moves to Pro, and the refused `order-3` now works with the same key:

```
"plan":"pro" ... "apiCalls":{"used":0,"limit":10000,"remaining":10000}
order-3  HTTP/1.1 200 OK
```

**Probe 4, a fake and a repeated message.** The fake one changes nothing. The real one, sent a second time, leaves the usage at 1:

```
(fake)      {"error":{"code":"invalid_signature","message":"The signature is missing, wrong or too old, so this message was not accepted."}} [400]
(real)      {"result":"saved"} [200]
(repeated)  {"result":"duplicate"} [200]
            "apiCalls":{"used":1,"limit":10000,"remaining":9999}
```

**Probe 5, the prices.** All 20 tests in `tests/cost.test.ts` pass, and `GET /usage` matches what I get by hand. On Free that is 998 × 1,250 + 2 × 12,000 = 1,271,500, and on Pro 1 × 12,000:

```
"plan":"pro" ... "costMicros":12000,"earlierPeriods":[{"plan":"free", ... "apiCalls":{"used":1000},"tokens":{"used":67480},"costMicros":1271500}]
```

## Groundwork

These are not boxes in the brief, but the rest depends on them.

### The app survives a database that goes away (piece 2)

I stopped PostgreSQL while the app was running, asked for `/health`, started it again and asked once more:

```
$ docker compose stop db
$ curl -s -w ' [%{http_code}]\n' localhost:3000/health
{"error":{"code":"database_unavailable","message":"The database can't be reached. Please try again shortly."}} [503]

$ docker compose start db
$ curl -s -w ' [%{http_code}]\n' localhost:3000/health
{"status":"ok"} [200]
```

### Bad input gets a clean 400 (piece 2, run again in piece 3 with an API key)

```
$ curl -s -w ' [%{http_code}]\n' -X POST localhost:3000/generate -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"broken": '
{"error":{"code":"invalid_json","message":"The request body is not valid JSON."}} [400]
```

### The tests pass (piece 2)

```
$ docker compose run --rm --build test
 ✓ tests/config.test.ts (9 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  3 passed (3)
      Tests  18 passed (18)
```

### Only a working API key gets in (piece 3)

`/usage` didn't exist yet at this point, so `404` means that the key was accepted.

```
$ docker compose run --rm --build seed
The demo customers are ready. Copy their API keys now, because they are shown only once.

  Northwind Books     mk_...
  Blue Kettle Studio  mk_...

Any older keys of these customers have stopped working.

$ curl -s -w ' [%{http_code}]\n' localhost:3000/usage
{"error":{"code":"invalid_api_key","message":"The API key is missing, wrong or cancelled. Send it in this header: Authorization: Bearer <api key>"}} [401]

$ curl -s -w ' [%{http_code}]\n' localhost:3000/usage -H "Authorization: Bearer $KEY"
{"error":{"code":"not_found","message":"There is nothing at GET /usage."}} [404]
```

### Running the demo data twice is safe (piece 3)

After a second run there are still two customers. The old keys are cancelled, and only hashes are stored:

```
        name        | plan_id |    key_hash     | cancelled
--------------------+---------+-----------------+-----------
 Blue Kettle Studio | free    | 281bd5127528... | t
 Blue Kettle Studio | free    | fe01425877d2... | f
 Northwind Books    | free    | 61b0a6000f45... | t
 Northwind Books    | free    | f8a596c15005... | f
```

### The database refuses bad data by itself (piece 3)

```
$ docker compose run --rm --build test
 ✓ tests/schema.test.ts (16 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/demo-data.test.ts (6 tests)
 ✓ tests/migrate.test.ts (4 tests)
 ✓ tests/config.test.ts (9 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/health.test.ts (4 tests)

 Test Files  7 passed (7)
      Tests  54 passed (54)
```

`tests/schema.test.ts` tries to save the bad rows directly, without going through my code: the same idempotency key twice, negative tokens, an event in another customer's period, two open periods, and Pro without a Stripe subscription.

## Stretch goal: usage alerts

This is not one of the boxes in the Definition of Done.

### An email at 80% and at 100%, once each (piece 11)

This ran in Docker, with the test inbox. Northwind Books is on Free, with 100,000 tokens. The number after each key is the total after that request:

```
order-1: 200   79,000    inbox: 0
order-2: 200   80,000
order-2: 200   80,000    (a retry)
order-3: 200   81,000    inbox: 1
order-4: 429   81,000    (30,000 more would not fit)
order-5: 200  100,000    inbox: 2

billing@northwind-books.example | You have used at least 80% of your AI tokens
billing@northwind-books.example | You have used all your AI tokens
```

### The mail server is down, and nothing is lost (piece 11)

I stopped the mail server. Blue Kettle Studio then jumped from 70% to 100% with one request, which still got its `200`. After the first failed try I restarted the app and started the mail server again. Only the 100% alert was saved, and it arrived on the second try:

```
Usage alert 18d9d5ff-b774-4b64-ad55-a83c3ab24389 (100% of tokens) for Blue Kettle Studio failed. Next try: 2026-12-30T17:59:27.558Z. Error: Connection timeout
Usage alert 18d9d5ff-b774-4b64-ad55-a83c3ab24389 (100% of tokens) for Blue Kettle Studio is sent

        name        | counted | threshold |  used  | status | attempts
--------------------+---------+-----------+--------+--------+----------
 Northwind Books    | tokens  |        80 |  80000 | sent   |        1
 Northwind Books    | tokens  |       100 | 100000 | sent   |        1
 Blue Kettle Studio | tokens  |       100 | 100000 | sent   |        2
```

This is the email:

```
Hello Blue Kettle Studio,

You have used 100,000 of 100,000 AI tokens on the Free plan. New requests that use tokens are refused until your limit resets.

Your limit resets on 1 January 2027 at 00:00 UTC. If you need more before then, you can upgrade to Pro.
```

### The tests that prove it (piece 11)

```
$ docker compose run --rm --build test
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/stripe-events.test.ts (29 tests)
 ✓ tests/usage-alerts.test.ts (35 tests)
 ✓ tests/usage-report.test.ts (17 tests)
 ✓ tests/schema.test.ts (26 tests)
 ✓ tests/checkout.test.ts (20 tests)
 ✓ tests/usage.test.ts (15 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/webhooks.test.ts (19 tests)
 ✓ tests/stripe-payments.test.ts (30 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/worker.test.ts (8 tests)
 ✓ tests/cost.test.ts (20 tests)
 ✓ tests/migrate.test.ts (6 tests)
 ✓ tests/get-usage.test.ts (7 tests)
 ✓ tests/config.test.ts (22 tests)
 ✓ tests/smtp-mailer.test.ts (6 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/demo-data.test.ts (7 tests)
 ✓ tests/alert-email.test.ts (5 tests)
 ✓ tests/transaction.test.ts (1 test)
 ✓ tests/upgrade.test.ts (1 test)
 ✓ tests/health.test.ts (4 tests)

 Test Files  23 passed (23)
      Tests  359 passed (359)
```

`tests/usage-alerts.test.ts` checks just under, exactly at and over both percentages, 20 requests at once, a retry, a new month, an upgrade, a mail server that is down and two copies of the app. `tests/smtp-mailer.test.ts` sends real SMTP to a small stand-in server. `tests/transaction.test.ts` checks that a dropped database connection no longer stops the app.

## Stretch goal: the nightly check with Stripe

This is not one of the boxes in the Definition of Done.

### A payment that my app never heard about (piece 12)

This ran in Docker, against Stripe's test mode. Blue Kettle Studio has paid for Pro there, but this database is new and never got a message about it. At first the app had no connection to Stripe. The plan stayed as it was, and the customer could still make a call:

```
Stripe check for Blue Kettle Studio failed. Next try: 2027-01-01T07:13:53.734Z. Error: An error occurred with our connection to Stripe. Request was retried 1 times.

POST /generate: 200
free, active, calls used: 1 of 1000
```

Then I started the app again with a connection. To avoid waiting for the night, the checks were due right away:

```
ALERT: Stripe check for Blue Kettle Studio: I had Free, but Stripe says Pro (active, 2026-12-30 to 2027-01-30). I corrected it. A message from Stripe seems to be lost.
Stripe check for Northwind Books: nothing to correct

pro, active, calls used: 0 of 10000
earlier: free, 1 call
```

### A second check changes nothing (piece 12)

The customer made one call on Pro, and then I made the check due again. The usage is still 1 and not 0:

```
Stripe check for Blue Kettle Studio: nothing to correct

pro, active, calls used: 1 of 10000
```

### A missed upgrade and a missed cancellation (piece 12)

I gave Northwind Books a subscription directly at Stripe, and cancelled it again after the first check. No message reached the app either time, and the table with Stripe's messages stayed empty:

```
ALERT: Stripe check for Northwind Books: I had Free, but Stripe says Pro (active, 2027-01-01 to 2027-02-01). I corrected it. A message from Stripe seems to be lost.
ALERT: Stripe check for Northwind Books: I had Pro (active, 2027-01-01 to 2027-02-01), but Stripe says Free. I corrected it. A message from Stripe seems to be lost.

        name        |  next_stripe_check_at  | stripe_check_failures
--------------------+------------------------+-----------------------
 Blue Kettle Studio | 2027-01-02 03:00:00+00 |                     0
 Northwind Books    | 2027-01-02 03:00:00+00 |                     0
```

### The tests that prove it (piece 12)

```
$ docker compose run --rm --build test
 ✓ tests/stripe-checks.test.ts (32 tests)
 ✓ tests/stripe-events.test.ts (29 tests)
 ✓ tests/generate.test.ts (40 tests)
 ✓ tests/usage-report.test.ts (17 tests)
 ✓ tests/schema.test.ts (26 tests)
 ✓ tests/usage-alerts.test.ts (35 tests)
 ✓ tests/limits.test.ts (26 tests)
 ✓ tests/worker.test.ts (12 tests)
 ✓ tests/usage.test.ts (15 tests)
 ✓ tests/checkout.test.ts (20 tests)
 ✓ tests/stripe-payments.test.ts (30 tests)
 ✓ tests/webhooks.test.ts (19 tests)
 ✓ tests/api-keys.test.ts (10 tests)
 ✓ tests/cost.test.ts (20 tests)
 ✓ tests/get-usage.test.ts (7 tests)
 ✓ tests/migrate.test.ts (6 tests)
 ✓ tests/config.test.ts (22 tests)
 ✓ tests/smtp-mailer.test.ts (6 tests)
 ✓ tests/errors.test.ts (5 tests)
 ✓ tests/demo-data.test.ts (7 tests)
 ✓ tests/alert-email.test.ts (5 tests)
 ✓ tests/upgrade.test.ts (1 test)
 ✓ tests/transaction.test.ts (1 test)
 ✓ tests/health.test.ts (4 tests)

 Test Files  24 passed (24)
      Tests  395 passed (395)
```

`tests/stripe-checks.test.ts` checks a missed payment, cancellation, failed payment and renewal, an app that was off for several nights, Stripe being down, a crash at the very end, a message that is only late, and two copies of the app.
