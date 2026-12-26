# Hookyard

**A webhook delivery service that doesn't lose events.** Your app sends one event; Hookyard delivers it to every
subscribed URL, signs it, retries when a receiver is down, and shows you what happened.

**[Try the live demo](https://hookyard-srihari.onrender.com/demo)** (free hosting, so the first load can take a minute)

TypeScript · Node.js · PostgreSQL · React. No Redis or message broker: the queue is built on PostgreSQL.

![Hookyard dashboard with live traffic and one failing endpoint](docs/dashboard-dark.png)

## Results

| Test | Result |
|---|---|
| **Crash test** (`pnpm chaos`): 4 workers, one force-killed every 1.5 s, receivers failing 10% of requests | 20,000 deliveries, 29 kills, **0 lost**, 1.3% delivered more than once |
| **Throughput** (`pnpm bench`) | **1,200 to 1,600 deliveries/s** |
| **One endpoint hangs:** median delivery time for the other endpoint | **7 ms** with protections on, over 20 s with them off |

Measured once each on a laptop (Core i5-10300H, 16 GB, Windows 11) with the database, workers, receiver and load
generator all on the same machine. Adding workers did not raise throughput there. Run the scripts to get your own numbers.

## Try it

You need Node.js 22+, pnpm, and PostgreSQL 14+ installed.

```sh
pnpm install
pnpm bootstrap   # creates .env and a private database in .pgdata, on port 5544
pnpm demo        # prints a link that opens the dashboard
```

If PostgreSQL's tools aren't installed, start the database with `docker compose up -d` and then run
`node scripts/bootstrap.mjs && pnpm migrate`.

The demo sends steady traffic to four receivers. Billing breaks after 30 seconds and recovers 40 seconds later: its queue
is held back while the others carry on, then the backlog clears.

## How it works

```mermaid
flowchart LR
  app[Your app] -->|POST /api/events| api[API]
  api -->|event + deliveries, one transaction| db[(PostgreSQL)]
  api -.->|wake-up| workers
  db -->|claim with a lease| workers[Workers]
  workers -->|signed POST| receivers[Receivers]
  workers -->|result or next retry| db
  db --> dashboard[Live dashboard]
```

1. **Accept.** The event and one delivery per subscribed endpoint are saved in one transaction. An `Idempotency-Key`
   makes it safe for your app to send the same request twice.
2. **Claim.** A worker takes due deliveries and holds each under a lease. If the worker dies, the lease runs out and
   another worker takes over.
3. **Send.** The request is signed using the [Standard Webhooks](https://www.standardwebhooks.com) format, so receivers can
   verify it with existing libraries.
4. **Retry or finish.** Failures wait longer each time, with random spread, and respect `Retry-After`. After the last
   attempt the delivery is kept so you can replay it.

## Engineering decisions

- **A concurrency limit that holds when workers race.** Counting requests in progress and claiming more in a single SQL
  statement can use an outdated count. The claim locks the endpoint first and counts in a later statement, which sees fresh data.
  [`queue.ts`](server/src/queue.ts)
- **Late results are ignored.** A worker that stalls past its lease may still report back. Every claim gets a new token, and
  a result only counts if its token is still current.
- **One bad receiver can't take over.** Each endpoint has its own limit, claims take turns between endpoints, and one project
  can use at most half of a worker. A circuit breaker pauses an endpoint that keeps failing, then tests it with a single request.
- **Wake-ups happen outside the transaction.** `NOTIFY` inside a transaction makes PostgreSQL commit such transactions one at
  a time. Hookyard sends one combined wake-up after commit, and polling covers any that get lost.
- **Webhook URLs can't reach private networks.** Addresses are checked when the connection is made, not only when the URL is
  saved, so a hostname that later points to an internal address is refused. Redirects aren't followed.
- **Payloads arrive exactly as sent.** JavaScript would round a large ID like `1234567890123456789`. Numbers keep their
  original digits, so the receiver gets the right ID with a valid signature.
- **Secrets are protected at rest.** Signing secrets are encrypted with AES-256-GCM and API keys are stored as hashes.

More detail and the alternatives considered: [docs/design.md](docs/design.md).

## Limits

- **At least once, not exactly once.** If a worker dies after sending but before saving the result, the event is sent again.
  Receivers should ignore a `webhook-id` they have already processed.
- **No ordering guarantee.** A retried event can arrive after a newer one.
- **PostgreSQL is the ceiling.** All work goes through one database.
- **Projects share workers.** The half-a-worker limit stops one project from taking over, but several busy ones together can
  still cause delays.
- **Not included:** user accounts, API rate limits, and email alerts for failing endpoints.

## API

Send `Authorization: Bearer <key>` with every request. Create a key with `pnpm --filter server project "My app"`, and run
the service with `pnpm build`, `pnpm --filter server api` and `pnpm --filter server worker`. To send webhooks to `localhost`
while developing, set `ALLOW_PRIVATE_TARGETS=true` in `.env`.

| Request | Purpose |
|---|---|
| `POST /api/events` | Send `{ "type": "order.paid", "payload": { … } }` |
| `GET` `POST /api/endpoints`, `PATCH` `DELETE /api/endpoints/:id` | Manage receivers |
| `POST /api/endpoints/:id/rotate-secret` | New secret; the old one works for 24 more hours |
| `POST /api/endpoints/:id/replay-dead` | Retry everything that was given up on |
| `GET /api/deliveries`, `GET /api/deliveries/:id` | Delivery log with every attempt |
| `POST /api/deliveries/:id/replay` | Send one delivery again |
| `GET /api/stats`, `GET /api/stream` | Current numbers, once or as a live stream |

## Tests

```sh
pnpm typecheck
pnpm test    # server tests against real PostgreSQL, plus dashboard unit tests
pnpm e2e     # browser tests with an accessibility scan (WCAG 2.1 AA)
pnpm chaos   # the crash test
pnpm bench   # the measurements above
```
