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

- [ ] Usage is checked against the tenant's plan, and requests over the limit are rejected.
- [ ] Responses carry the correct status codes (429 / 402) and a message explaining why.

## Cost calculation

- [ ] Monthly usage rolls up into a cost figure per tenant.
- [ ] AI token pricing handles cached input tokens, reasoning tokens and output pricing correctly.
- [ ] Pricing constants are pinned and covered by tests.

## Stripe integration

- [ ] Subscription checkout works end to end in Stripe test mode.
- [ ] Webhooks verify signatures, ignore duplicate events, and update the tenant's plan and status.

## Data model, tests and documentation

- [ ] The database includes tenants, plans, subscriptions and usage events, and customer data is isolated per tenant.
- [ ] Tests cover duplicate usage, quota boundaries (at, just under, over), cost calculations, invalid webhooks and duplicate webhooks.
- [ ] README, architecture diagram and setup instructions, and the submission files are present.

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

`/usage` doesn't exist yet, so `404` means that the key was accepted.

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
