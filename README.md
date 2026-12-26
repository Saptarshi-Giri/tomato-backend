# Tomato Backend

**Order → payment → dispatch → live tracking** for a single-city food delivery service built for **50,000 orders/day**.
When food is ready, the nearest free rider gets an offer within seconds. No order can go to two riders, no rider can carry more than their capacity, and customers watch the rider move live with an ETA.

![Node](https://img.shields.io/badge/Node-22-339933) ![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6) ![Postgres](https://img.shields.io/badge/Postgres-17-4169E1) ![Redis](https://img.shields.io/badge/Redis-7-DC382D) ![Tests](https://img.shields.io/badge/race%20tests-3%2F3-brightgreen)

| | |
|---|---|
| **Live API** | https://tomato-api-h2n7.onrender.com |
| **Swagger / OpenAPI** | https://tomato-api-h2n7.onrender.com/docs |
| **Health** | https://tomato-api-h2n7.onrender.com/health |
| **Architecture** | [ARCHITECTURE.md](./ARCHITECTURE.md) |

> ⏱ Free-tier hosting sleeps after 15 min idle, so the **first request can take ~1 minute**. Open `/health` first and wait for `{"status":"ok"}`.

---

## Contents
1. [Highlights](#highlights)
2. [Quick start for evaluators](#quick-start-for-evaluators)
3. [Local setup](#local-setup)
4. [Environment](#environment)
5. [Test logins](#test-logins)
6. [API reference](#api-reference)
7. [Feature status](#feature-status)
8. [Verification and results](#verification-and-results)
9. [Project layout](#project-layout)
10. [Known limitations](#known-limitations)
11. [AI usage log](#ai-usage-log)

---

## Highlights

- **Zero double assignment, by construction.** Four independent layers (unique index, row locks, conditional updates, queue dedupe), proven by race tests and a load simulator. See [ARCHITECTURE.md](./ARCHITECTURE.md#dispatch-and-double-assignment-prevention).
- **Capacity enforced atomically.** `UPDATE ... WHERE active_count < capacity` plus a database CHECK constraint, and pending offers count against capacity.
- **Self-healing dispatch.** A sweeper re-queues READY orders that lost their job, so a crashed worker cannot strand an order.
- **Location writes never touch Postgres.** Redis GEO + pub/sub: about 400 writes/s for 2,000 riders is trivial.
- **Realtime tracking over SSE** with `snapshot`, `status`, `location` and `eta` events, plus a heartbeat that repairs missed messages.
- **Payments done properly.** HMAC over the raw body, replay window, timing-safe compare, event-id dedupe.
- **Grounded AI support.** Gemini function-calling over read-only, ownership-scoped tools, with an auditable `facts` trail and a rules fallback.
- **One consistent error format**, OpenAPI docs, rate limiting (bonus) and idempotent order creation.

---

## Quick start for evaluators

1. Wake the service: `https://tomato-api-h2n7.onrender.com/health`
2. Create test actors (riders, restaurants, customers, with tokens):

```bash
curl -s -X POST https://tomato-api-h2n7.onrender.com/api/eval/actors \
  -H 'content-type: application/json' \
  -d '{"riders":5,"restaurants":2,"customers":3,"near":{"lat":20.29,"lng":85.82},"rider_capacity":2}'
```

3. Use any returned `token` as `Authorization: Bearer <token>`.
4. Typical flow:

```bash
# customer: place an order (idempotent)
curl -X POST $BASE/api/orders -H "authorization: Bearer $CUSTOMER" \
  -H "Idempotency-Key: $(uuidgen)" -H 'content-type: application/json' \
  -d '{"restaurant_id":"<id>","items":[{"name":"Pizza","price":250,"qty":2}],"dest":{"lat":20.3,"lng":85.83}}'

# payment provider: signed webhook (see "Payment webhook" below) → order becomes ACCEPTED
# restaurant: POST $BASE/api/orders/:id/status {"status":"READY"}   → dispatch starts
# rider:      POST $BASE/api/riders/:id/location {"lat":..,"lng":..} → rider becomes "online"
#             GET  $BASE/api/riders/:id/offers                        → {offers:[{offer_id,order_id}]}
#             POST $BASE/api/riders/:id/offers/:offerId/accept
# customer:   GET  $BASE/api/orders/:id/track?token=$CUSTOMER         → SSE stream
```

---

## Local setup

Prerequisites: **Node 22**, **Docker Desktop**.

```bash
git clone https://github.com/Saptarshi-Giri/tomato-backend.git
cd tomato-backend
cp .env.example .env            # PowerShell: Copy-Item .env.example .env
docker compose up -d            # Postgres 17 + Redis 7
npm ci
npm run migrate                 # create schema
npm run seed                    # create the admin user
npm run dev                     # http://localhost:3000  (Swagger at /docs)
```

Tests and simulation (server must be running):

```bash
npm test                                          # 3 race tests, ~25 s
RIDERS=100 ORDERS=300 SPREAD_SEC=120 npm run simulate
# PowerShell:
# $env:RIDERS="100"; $env:ORDERS="300"; $env:SPREAD_SEC="120"; npm run simulate
```

Point them at any deployment with `TEST_BASE_URL` (tests) or `BASE_URL` (simulator). The simulator prints `PASS`/`FAIL` plus double assignments, over-capacity and READY→assigned latency percentiles.

---

## Environment

All variables are documented in `.env.example` with placeholder values. **No real secrets are committed.**

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_SECRET` | Signs auth tokens |
| `WEBHOOK_SECRET` | HMAC secret for `/api/payments/webhook` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Admin account created by the seed on startup |
| `ENABLE_EVAL_HOOKS` | `true` enables `POST /api/eval/actors` |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | AI support (optional; without a key it uses the rules fallback) |
| `DISPATCH_RADIUS_KM` | Rider search radius, default `5` |
| `PORT` | HTTP port, default `3000` |
| `RATE_LIMIT_ENABLED` | `true` turns rate limiting on |
| `RATE_LIMIT_MULTIPLIER` | Scales all rate limits (default `1`) |

---

## Test logins

| Role | Login |
|---|---|
| **Admin** | `admin@tomato.test` / `Tomato-Admin-2026!` (`POST /api/auth/login`) |
| **Rider / restaurant / customer** | Created on demand by `POST /api/eval/actors`, which returns ids and tokens |

The admin password is a throwaway for this demo instance only.

---

## API reference

Interactive docs: **`/docs`** (OpenAPI JSON at `/openapi.json`). Every error is `{"error":{"code","message","details?"}}`.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/orders` | customer | Requires `Idempotency-Key`. 201 on create, **200 on replay** with the same order |
| GET | `/api/orders/:id` | owner, admin | Returns `id`, `status`, `total`, `rider_id`, … |
| POST | `/api/orders/:id/status` | restaurant, rider, admin, customer (cancel) | Row-locked state machine; illegal transition → 409 |
| GET | `/api/orders/:id/track` | owner | **SSE**: `snapshot`, `status`, `location`, `eta`. `?token=` allowed for this route only |
| POST | `/api/riders/:id/location` | rider | Redis GEO write, no DB hit |
| GET | `/api/riders/:id/offers` | rider | `{offers:[{offer_id, order_id}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | rider | 200 for exactly one accept; 409 `OFFER_EXPIRED` / `OFFER_NOT_PENDING` / `ORDER_UNAVAILABLE` / `CAPACITY_FULL` |
| POST | `/api/payments/webhook` | payment provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |
| POST | `/api/support/ask` | customer | AI support. Returns `answer`, `source`, `tool_calls`, `facts` |
| GET | `/api/support/delays` | admin | Delay-cause summary for ops |
| POST | `/api/eval/actors` | public (flag-gated) | Creates riders, restaurants, customers with tokens |
| POST | `/api/auth/register`, `/api/auth/login` | public | JWT auth |
| GET | `/health`, `/docs`, `/openapi.json` | public | |

### Payment webhook

```bash
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<id>","amount":500}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac 'whsec_aiopen_r2_test' | sed 's/^.* //')
curl -X POST $BASE/api/payments/webhook -H "content-type: application/json" \
  -H "X-Signature: t=$T,v1=$SIG" -d "$BODY"
```

Forged, stale (older than 5 minutes) and duplicate events are handled: 401, 401 and an acknowledged no-op respectively.

---

## Feature status

| Area | Status | Notes |
|---|---|---|
| Auth + roles + single error format | ✅ Done | customer, restaurant, rider, admin |
| Order state machine | ✅ Done | Row-locked; repeated status is a no-op; payment gate before ACCEPTED |
| Idempotent order create | ✅ Done | `UNIQUE(customer_id, idempotency_key)` |
| Rider location store | ✅ Done | Redis GEO, online = seen < 60 s, 10 s sweeper |
| Dispatch under concurrency | ✅ Done | Offers, 30 s TTL, atomic capacity, self-healing sweeper |
| Realtime tracking + ETA | ✅ Done | SSE, Redis pub/sub, heartbeat repair |
| Payment webhook | ✅ Done | HMAC, replay window, dedupe |
| AI support | ✅ Done | Gemini function calling + rules fallback |
| OpenAPI `/docs` | ✅ Done | |
| Rate limiting (bonus) | ✅ Done | Redis fixed window, 429 + `Retry-After` |
| Batching / surge (bonus) | ⬜ Not implemented | Listed under next steps |

---

## Verification and results

### Race tests (`npm test`, 3/3 on local **and** on the live deployment)

| Test | Proves |
|---|---|
| Parallel accepts of one offer | 10 simultaneous accepts → exactly **1 × 200, 9 × 409** |
| Capacity and release | Rider with capacity 2 never gets a 3rd offer; a slot reopens after DELIVERED |
| Parallel dispatch | 10 riders, 30 orders, capacity 2 → no order won twice, **exactly 20 assignments**, no rider above capacity, confirmed from the API |

### Load simulation (`npm run simulate`)

| Scenario | Created | Double assignments | Over capacity | READY → assigned |
|---|---|---|---|---|
| Local, 100 riders × 200 orders | 200/200 | **0** | **0** | p50 0.7 s, p95 1.1 s |
| Local, 100 riders × 300 orders* | 300/300 | **0** | **0** | integrity held; see footnote |
| **Live (Render free tier)**, 20 riders × 40 orders | 40/40 | **0** | **0** | p50 1.0 s, p95 1.6 s |

\* Run back-to-back with the previous run, so its riders still counted as online for up to 60 s and inflated the latency tail. Safety numbers are unaffected. For clean latency numbers, wait 70 s between runs.

### Other checks performed
- Webhook: forged, stale, valid and duplicate events behave as specified.
- Location: GEO ranking is correct (0.82 km vs 10.68 km), and offline riders are swept.
- Offer timeout moves to the next rider; a late accept returns `409 OFFER_EXPIRED`.
- Tracking demo: snapshot → ACCEPTED → READY → rider assigned → locations with shrinking ETA → PICKED_UP → DELIVERED (ETA 0).
- Support: grounded answers (`source: llm`), a prompt-injection attempt did not change the facts, and another customer's order returns 404.
- Rate limiting: 20 × 401 then 429 on login, with `Retry-After` and `X-RateLimit-*` headers.

---

## Project layout

```
src/
  server.ts            app wiring, middleware, workers
  orders.ts            state machine, idempotent create, offer accept
  dispatch.ts          offers, expiry, sweeper, worker
  locations.ts         Redis GEO store
  tracking.ts  eta.ts  SSE + ETA model
  events.ts            publish order events after commit
  rateLimit.ts         Redis fixed-window limiter
  schema.sql  migrate.ts  seed.ts  db.ts  redis.ts  queue.ts  auth.ts  errors.ts  openapi.ts
  routes/              auth, orders, riders, payments, support, eval
  support/             tools.ts, agent.ts (AI support)
tests/dispatch.race.test.ts
scripts/               simulate.mjs, track-demo.mjs, gemini-check.mjs
render.yaml            one-click deploy blueprint
docker-compose.yml     local Postgres + Redis
```

---

## Known limitations

- **Free-tier hosting:** cold starts after 15 min idle; free Key Value may restart and lose data (the sweepers and the database rebuild state); the free Postgres expires after 30 days.
- **ETA** is a simple model (distance, fixed speed, prep and handover constants), not a routing engine.
- **Single region, single web instance** (the worker runs in-process). The scaling path is in [ARCHITECTURE.md](./ARCHITECTURE.md#scaling-path).
- Batching and surge pricing are not implemented.

---

## AI usage log

| Where | Tool | What it did | How I checked it |
|---|---|---|---|
| Planning | Claude (Anthropic) | Turned the brief into a 4-day plan | Matched against the scoring areas and checklist |
| Code | Claude | Drafted schema, state machine, dispatch, tracking, webhook, rate limiter, tests, simulator | Ran everything: race tests, simulator, manual API calls, local and live |
| Debugging | Claude | Diagnosed from pasted logs | Reproduced each issue, re-ran after each fix |
| Docs | Claude | Drafted README and ARCHITECTURE | Reviewed against the code and real results |
| Runtime | Gemini (`@google/genai`) | Only powers `/api/support/ask` | Tool-grounded; answers with no tool call are discarded; rules fallback |

Notable corrections along the way:
- The support agent was first designed for an Anthropic key, then moved to Gemini.
- `gemini-2.5-flash` returned 404, so the model became `gemini-3.5-flash-lite`.
- The live test run exposed a test-isolation bug (leftover READY orders). I fixed the test, not the dispatcher, and confirmed the dispatcher's guarantees held.
- A misplaced event publish in `tryOffer` was moved to after the commit in `acceptOffer`.

The tool names used by the support agent (`get_order_status`, `get_rider_location`, `get_eta`, `get_order_timeline`, `classify_delay`) are my choice, since the brief does not list any.