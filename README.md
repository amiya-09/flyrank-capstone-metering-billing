# Usage Metering & Billing Engine

A backend service for a company that sells software by subscription. For each customer it answers three questions: how much have they used, what does it cost, and have they reached their limit?

**Where it stands:** I am building this in small pieces. The app, the demo customers, the API keys, the metering, the limits, the pricing and the monthly totals work. Stripe comes next. The full plan is in [docs/DESIGN.md](docs/DESIGN.md).

## Run it

You need Docker, and nothing else.

```
docker compose up --build
```

This starts PostgreSQL, waits until it is ready, and then starts the app on http://localhost:3000. To check it, open a second terminal:

```
curl http://localhost:3000/health
```

It answers `{"status":"ok"}`.

The app creates its own tables when it starts. To add the demo data, run this in the second terminal:

```
docker compose run --rm --build seed
```

It adds two customers on the Free plan and prints an API key for each. Copy the keys, because they are shown only once. If you lose them, run the command again: you get new keys, and the old ones stop working.

Every address except `/health` needs a key. A missing or wrong one gets a `401`.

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

If port 3000 is already taken, copy `.env.example` to `.env` and change `PORT`. Everything else has a default.

To stop, press Ctrl+C. To also delete the database, run `docker compose down -v`.

## Reach the limit

Free allows 1,000 calls and 100,000 tokens a month. The quickest way to see a limit is with tokens. Send the request above with a new key and `"inputTokens":90000`, and then once more with another new key. The second one gets a `429`:

```
{"error":{"code":"quota_exceeded","message":"This request needs 92,800 AI tokens, and you have used 96,600 of 100,000 on the Free plan. ..."}}
```

A refused request saves nothing, so its key can be used again later. The `Retry-After` header says how many seconds are left until the limit resets.

A `402` means something else: the last payment for Pro failed. You can't see that one yet, because Pro needs Stripe.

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
Data       src/data     PostgreSQL
```

`src/app.ts` connects the three layers, and `src/server.ts` starts the app.

The tables are in `migrations`, as numbered SQL files. At startup the app runs the files that the database hasn't seen yet. To change a table later, I add a new file and never edit an old one.

## Known limits

- `GET /usage` shows the last 12 earlier periods. Older ones stay in the database, but no address shows them.
- A price change needs a new version of the app, because the prices are in the code.
- Nobody can upgrade to Pro yet, although the message at the limit suggests it.
- There is no way to sign up. The only customers are the two from the demo data.
- PostgreSQL has no port on your computer, so it can't clash with another database there. To look inside, run `docker compose exec db psql -U billing billing`.
