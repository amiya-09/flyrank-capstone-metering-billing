# Evidence

One proof for each box in the brief's Definition of Done. I tick a box only when its proof is pasted here.

## Metering

- [ ] A billable action creates exactly one usage event, even when it is retried.
- [ ] A test proves double-counting cannot happen.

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
