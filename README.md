# Usage Metering & Billing Engine

A backend service for a company that sells software by subscription. For each customer it answers three questions: how much have they used, what does it cost, and have they reached their limit?

**Where it stands:** I am building this in small pieces. The project skeleton works: the app, PostgreSQL, a health check and the tests. Metering, limits, pricing and Stripe come next. The full plan is in [docs/DESIGN.md](docs/DESIGN.md).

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

If port 3000 is already taken, copy `.env.example` to `.env` and change `PORT`. Everything else has a default.

To stop, press Ctrl+C. To also delete the database, run `docker compose down -v`.

## Run the tests

```
docker compose run --rm --build test
```

The tests use a real PostgreSQL, in a database of their own.

## How it is built

```
HTTP       src/http     routes, input checks, status codes
  |
Logic      src/logic    the rules. Knows nothing about Express or SQL
  |
Data       src/data     PostgreSQL
```

`src/app.ts` connects the three layers, and `src/server.ts` starts the app.

## Known limits

- There is no billing logic yet, so the only endpoint is `GET /health`.
- PostgreSQL has no port on your computer, so it can't clash with another database there. To look inside, run `docker compose exec db psql -U billing billing`.
