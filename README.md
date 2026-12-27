# Usage Metering & Billing Engine

A backend service for a company that sells software by subscription. For each customer it answers three questions: how much have they used, what does it cost, and have they reached their limit?

**Where it stands:** I am building this in small pieces. The app, the demo customers, the API keys and the metering work. Limits, pricing and Stripe come next. The full plan is in [docs/DESIGN.md](docs/DESIGN.md).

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

Run it a second time without changing anything. You get the same `eventId` and an extra header, `Idempotent-Replayed: true`, and nothing new is counted. That is what makes a retry safe.

Change a number but keep the key, and you get a `409`. A new request needs a new key.

If port 3000 is already taken, copy `.env.example` to `.env` and change `PORT`. Everything else has a default.

To stop, press Ctrl+C. To also delete the database, run `docker compose down -v`.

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

- Nobody is blocked at their limit yet, and the answer doesn't show a cost yet.
- There is no way to sign up. The only customers are the two from the demo data.
- PostgreSQL has no port on your computer, so it can't clash with another database there. To look inside, run `docker compose exec db psql -U billing billing`.
