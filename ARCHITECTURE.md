# Architecture

> Companion to the [README](./README.md). Everything here describes what is implemented and tested, not aspirations.

## Contents
1. [System overview](#system-overview)
2. [Design goals](#design-goals)
3. [Order lifecycle](#order-lifecycle)
4. [Data model](#data-model)
5. [Dispatch and double-assignment prevention](#dispatch-and-double-assignment-prevention)
6. [Late accept after timeout](#late-accept-after-timeout)
7. [Location writes at scale](#location-writes-at-scale)
8. [Realtime tracking and ETA](#realtime-tracking-and-eta)
9. [Payment webhook](#payment-webhook)
10. [AI support](#ai-support)
11. [Rate limiting](#rate-limiting)
12. [Failure modes](#failure-modes)
13. [Scaling path](#scaling-path)
14. [Trade-offs](#trade-offs)

---

## System overview

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app]
    R[Rider app]
    RS[Restaurant]
    PAY[Payment provider]
  end

  C -->|POST /orders, GET /track SSE| API
  R -->|location, offers, accept| API
  RS -->|status updates| API
  PAY -->|signed webhook| API

  subgraph Service["Node.js service (Express 5)"]
    API[HTTP API + auth + rate limit]
    W[Dispatch worker<br/>BullMQ, concurrency 20]
    SW[Sweepers<br/>offline riders 10 s<br/>stranded orders 5 s]
  end

  API <--> PG[(Postgres 17<br/>source of truth)]
  API <--> RD[(Redis 7<br/>GEO, pub/sub, queue, counters)]
  W <--> PG
  W <--> RD
  SW <--> RD
  SW <--> PG
  API -->|support/ask| G[Gemini]
```

| Store | Holds | Why |
|---|---|---|
| **Postgres** | users, restaurants, riders, orders, offers, payment events | Transactions and row locks give the correctness guarantees |
| **Redis** | rider positions (GEO), liveness (ZSET), dispatch queue (BullMQ), pub/sub, rate-limit counters | Fast, ephemeral, rebuildable data |

**Rule of thumb:** anything that must never be wrong (who owns an order, how many orders a rider carries) lives in Postgres. Anything that can be re-derived in seconds (where a rider is, who is online) lives in Redis.

---

## Design goals

| Goal | How it is met |
|---|---|
| Nearest free rider within seconds | Redis GEOSEARCH + queue worker; measured p50 ≈ 1 s, p95 ≈ 1.6 s |
| No order to two riders | Four independent layers (below) |
| No rider over capacity | Atomic conditional update + CHECK constraint |
| Live rider position + ETA | SSE fed by Redis pub/sub |
| Survive crashes and retries | Idempotency keys, deterministic job ids, sweepers |

---

## Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: payment webhook (PAID)
  PLACED --> CANCELLED
  ACCEPTED --> READY: restaurant
  ACCEPTED --> CANCELLED
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  READY --> CANCELLED: restaurant/admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- Each transition runs in a transaction with `SELECT ... FOR UPDATE` on the order row, so two writers cannot interleave.
- Illegal transitions return **409**. Repeating the current status is a **no-op**.
- `ACCEPTED` requires `payment_status = PAID` (409 `PAYMENT_REQUIRED`).
- Customers can cancel only from `PLACED` or `ACCEPTED`.
- **Idempotent create:** `UNIQUE(customer_id, idempotency_key)` with `ON CONFLICT DO NOTHING`. A retry returns the original order with **200** instead of creating a duplicate (the first call returns 201).
- Events are published to Redis only **after** the transaction commits, so subscribers never see state that was rolled back.

---

## Data model

Simplified from `src/schema.sql`.

```mermaid
erDiagram
  USERS ||--o{ ORDERS : places
  USERS ||--o| RIDERS : "is"
  USERS ||--o{ RESTAURANTS : owns
  RESTAURANTS ||--o{ ORDERS : receives
  RIDERS ||--o{ ORDERS : "delivers"
  ORDERS ||--o{ OFFERS : "offered via"
  RIDERS ||--o{ OFFERS : receives
  ORDERS ||--o{ PAYMENT_EVENTS : "paid by"

  USERS { uuid id PK
          text email
          text role }
  RIDERS { uuid id PK
           int capacity
           int active_count "CHECK 0..capacity" }
  ORDERS { uuid id PK
           text status "CHECK state set"
           text payment_status
           uuid rider_id "NULL until accepted"
           text idempotency_key "UNIQUE with customer_id"
           jsonb items
           numeric total
           timestamptz ready_at }
  OFFERS { uuid id PK
           text status "PENDING, ACCEPTED, EXPIRED"
           timestamptz expires_at }
  PAYMENT_EVENTS { text id PK "provider event id" }
```

Constraints and indexes that carry correctness:

| Object | Purpose |
|---|---|
| `UNIQUE(customer_id, idempotency_key)` on `orders` | Safe retries of order creation |
| `one_pending_offer` (partial unique on `offers(order_id) WHERE status='PENDING'`) | At most **one live offer per order** |
| `CHECK (active_count BETWEEN 0 AND capacity)` on `riders` | Capacity can never be violated, even by a bug |
| `payment_events.id` primary key | A replayed webhook cannot apply twice |
| `orders_ready_unassigned` index | Cheap scan for the stranded-order sweeper |

---

## Dispatch and double-assignment prevention

```mermaid
sequenceDiagram
  autonumber
  participant RS as Restaurant
  participant API
  participant Q as BullMQ
  participant W as Worker
  participant RD as Redis GEO
  participant PG as Postgres
  participant RI as Rider

  RS->>API: status READY
  API->>PG: UPDATE order under row lock, then COMMIT
  API->>Q: add job dispatch-orderId
  Q->>W: dispatch job
  W->>RD: GEOSEARCH nearest online riders
  W->>PG: tryOffer - lock order, lock rider, check capacity
  PG-->>W: offer created, PENDING, TTL 30 s
  W->>Q: add job expire-offerId, delay 30 s
  RI->>API: GET offers
  RI->>API: POST accept
  API->>PG: lock offer, order, rider and run atomic capacity update
  PG-->>API: ACCEPTED, exactly one winner
  API-->>RI: 200 for the winner, 409 for the others
```

### Four independent layers

| # | Layer | Mechanism | What it stops |
|---|---|---|---|
| 1 | **One live offer per order** | Partial unique index `one_pending_offer` | Two workers offering the same order to two riders at once |
| 2 | **Locked, conditional accept** | `FOR UPDATE` on offer → order → rider, then `UPDATE orders ... WHERE rider_id IS NULL` | Two riders accepting the same order simultaneously. Exactly one wins |
| 3 | **Atomic capacity** | `UPDATE riders SET active_count = active_count + 1 WHERE id=$1 AND active_count < capacity`, backed by a CHECK | A rider taking more than they can carry, even under parallel accepts |
| 4 | **Queue and sweeper discipline** | Deterministic job ids (`dispatch-<orderId>`, `expire-<offerId>`) and a 5 s sweeper | Duplicate jobs; orders stranded by a lost job or crashed worker |

Notes:
- **Lock order** is consistent (order before rider), which avoids deadlocks between concurrent offers and accepts.
- **Capacity counts pending offers.** `tryOffer` compares `active_count + pending offers` with capacity, so a rider is never offered more work than they could accept.
- **Fairness:** a rider offered an order in the last 2 minutes is excluded for it, so a timeout or ignored offer moves to the next-nearest rider.
- Capacity is released when an order becomes `DELIVERED` or `CANCELLED`.
- Radius is `DISPATCH_RADIUS_KM` (default 5). Orders with no rider nearby are retried by the sweeper rather than failed.

### Evidence

- Race test: 10 parallel accepts of one offer → **1 × 200, 9 × 409**.
- Parallel dispatch test: 30 orders, 10 riders, capacity 2 → exactly **20** assignments, no order twice, no rider above 2, confirmed from the API.
- Simulator: 100 riders × 200 orders → **0 double assignments, 0 over capacity**.

---

## Late accept after timeout

**Question:** a rider taps accept after the 30 s offer has expired.

**Answer:** the accept returns **`409 OFFER_EXPIRED`** and changes nothing.

1. The handler opens a transaction and locks the offer row.
2. It compares `expires_at` to the **database clock** (`now()`), not to whether the expire job has run yet. So a rider cannot sneak in during the gap between expiry and the job firing.
3. If expired: no order update, no capacity change, no side effects.
4. Meanwhile the expire job has marked the offer `EXPIRED` and the order is back in the dispatch flow for the next-nearest rider.

Related outcomes: accepting an offer that is no longer pending → `OFFER_NOT_PENDING`; order taken or cancelled → `ORDER_UNAVAILABLE`; rider full → `CAPACITY_FULL`. All are 409, so clients retry logic is simple: refresh offers.

---

## Location writes at scale

A location ping performs **no Postgres write**:

```
GEOADD  riders:geo   lng lat riderId
ZADD    riders:seen  <now> riderId
PUBLISH rider-loc:<riderId> {lat,lng,ts}
```

| Aspect | Design |
|---|---|
| Cost per ping | Three O(log N) Redis commands, microseconds |
| Load (assumption: 2,000 online riders, 1 ping / 5 s) | ≈ 400 writes/s, comfortable for one Redis node |
| Abuse protection | 120 pings/min per rider (429 beyond that) |
| Liveness | "Online" means seen within 60 s; a 10 s sweeper removes stale riders from the GEO set |
| Reads | `GEOSEARCH` for the nearest riders, then `ZMSCORE` to filter by liveness |
| If one node is not enough | Shard `riders:geo` by geohash cell or rider id; queries are local to an area, so fan-out stays small |

Because positions are ephemeral, losing Redis costs at most one ping interval: riders reappear on their next ping.

---

## Realtime tracking and ETA

`GET /api/orders/:id/track` streams Server-Sent Events:

| Event | When |
|---|---|
| `snapshot` | On connect: current status, rider, last location, ETA |
| `status` | After every committed order transition |
| `location` | When the assigned rider pings |
| `eta` | Recomputed on each location update or status change |

- **Fan-out:** the server subscribes to a rider's Redis channel only while at least one client is watching, and unsubscribes afterwards.
- **Self-healing:** a 15 s heartbeat re-reads the order from Postgres and re-sends state, so a missed pub/sub message cannot leave a client stale.
- **Auth:** SSE uses `EventSource`, which cannot set headers, so `?token=` is accepted for this one GET route only.

**ETA model** (`src/eta.ts`), stage-aware:

| Component | Value |
|---|---|
| Travel speed | 20 km/h |
| Road factor on straight-line distance | × 1.3 |
| Restaurant prep (before READY) | 15 min |
| Assignment guess (READY, no rider yet) | 5 min |
| Handover at pickup | 2 min |

ETA is 0 once delivered. This is intentionally simple; see [Trade-offs](#trade-offs).

---

## Payment webhook

```
X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

1. **Raw body:** the exact bytes are captured by the JSON parser's `verify` hook, because re-serialised JSON would not match the signature.
2. **Replay window:** `|now − t| ≤ 5 minutes`.
3. **Constant-time compare** of the expected and received signature.
4. **Dedupe:** the provider event id is the primary key of `payment_events`; a duplicate is acknowledged (200) but not applied again.
5. **Apply:** amount is checked (accepted in major units or ×100), the order is marked PAID and moved to `ACCEPTED`, and an SSE event is published after commit.

Outcomes: forged → 401, stale → 401, valid → 200 and applied, duplicate → 200 and ignored.

---

## AI support

`POST /api/support/ask` answers customer questions from **live data**, not from the model's imagination.

```mermaid
flowchart LR
  Q[Question + order_id] --> A{Ownership check}
  A -- not yours --> N[404]
  A -- ok --> L[Gemini function-calling loop<br/>12 s timeout]
  L -->|tool calls| T[get_order_status · get_rider_location · get_eta<br/>get_order_timeline · classify_delay]
  T --> L
  L -->|answer + tools used| R[Response: answer, source, tool_calls, facts]
  L -. no tool call / error / timeout .-> F[Rules-based fallback]
  F --> R
```

- **Grounding:** the response includes `tool_calls` and `facts`, so every answer can be audited against the data it used.
- **No-tool answers are discarded.** If the model answers without calling a tool, the answer is thrown away and the rules fallback is used.
- **Delay diagnosis:** `classify_delay` returns one of `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `OFFER_TIMEOUTS`, `PICKUP_DELAY`, `RIDER_OFFLINE`, `DELIVERY_DELAY`. Admin `GET /api/support/delays` aggregates them for operations.
- **Isolation:** tools are read-only and scoped to the caller's own orders. Another customer's order id returns 404, and a prompt-injection test did not change the facts returned.
- **Availability:** with no key, an error or a timeout, the rules fallback answers (`source: "rules"`).

---

## Rate limiting

Redis fixed window (`INCR` + `PEXPIRE NX`), keyed per user, or per IP when unauthenticated. It fails **open** if Redis is unavailable, because blocking all traffic is worse than briefly not limiting.

| Scope | Limit / min |
|---|---|
| Global `/api` | 1,200 |
| Auth | 20 per IP |
| Rider location | 120 |
| Order create | 300 |
| Support ask | 20 |

Webhook and eval routes are exempt. Responses are `429 RATE_LIMITED` with `Retry-After` and `X-RateLimit-Limit/Remaining/Reset`.

---

## Failure modes

| Failure | What happens |
|---|---|
| Client retries `POST /orders` | Same `Idempotency-Key` → original order, 200 |
| Webhook delivered twice | Second is acknowledged and ignored (event id PK) |
| Rider ignores an offer | Expire job at 30 s frees the order; next-nearest rider is offered it |
| Rider accepts late | 409 `OFFER_EXPIRED`, no state change |
| Two riders accept at once | One 200; the other 409 |
| Worker crashes mid-dispatch | Sweeper re-queues READY, unassigned, offer-less orders within 5 s |
| Redis restarts | Positions rebuild on next pings; liveness repopulates; sweepers re-queue stranded orders |
| Rider app goes silent | Offline after 60 s; swept from GEO; their pending offer expires |
| SSE message missed | 15 s heartbeat re-reads Postgres and re-sends state |
| Gemini slow or down | 12 s timeout → rules fallback |
| Redis down for rate limiting | Limiter fails open |

---

## Scaling path

Measured today: one small free-tier web instance with the worker in-process, handling the simulated load with p95 ≈ 1.6 s.

Back-of-envelope for the stated target (assumptions, not measurements): 50,000 orders/day ≈ 0.6 orders/s average, perhaps 10× at the lunch peak, so ~6 orders/s needing dispatch. Each dispatch is a handful of indexed queries and one GEOSEARCH. One modest Postgres and one Redis node cover this with headroom, and the design scales further by:

1. **Splitting the worker** into its own service; the queue already coordinates multiple consumers (deterministic job ids, row locks).
2. **Scaling the web tier horizontally.** It is stateless apart from SSE connections, which are rebuilt from Redis pub/sub.
3. **Read replicas** for order reads; writes stay on the primary.
4. **Sharding rider positions** by geohash cell if a single Redis node becomes the limit.
5. **Per-area dispatch workers** if the city grows into multiple zones.

---

## Trade-offs

| Decision | Why | Cost |
|---|---|---|
| **Postgres row locks, not a Redis lock, for assignment** | Correctness lives in the same transaction as the data; a lock cannot expire mid-operation | Slightly more DB work per accept |
| **Offer-then-accept, not instant assignment** | Riders can decline; capacity is checked at offer and accept | Up to one TTL of delay if a rider ignores an offer |
| **Redis for locations** | Pings are frequent and disposable | A Redis wipe loses positions until the next ping |
| **Fixed-window rate limiting** | Simple, one Redis round-trip | Allows a burst at window boundaries |
| **Straight-line ETA with constants** | No routing dependency, deterministic, testable | Less accurate than a routing engine with traffic |
| **Worker in the web process** | One deployable unit on a free tier | No independent scaling yet (see Scaling path) |
| **Fail-open limiter** | Availability over strictness | Unlimited traffic while Redis is down |
| **LLM only behind tools, with fallback** | Auditable, safe answers; works with no key | Less free-form than an unconstrained assistant |

## Free-tier caveats

Render free web services sleep after 15 minutes idle (about a minute to wake). Free Key Value may restart and drop data; the design tolerates this (see Failure modes). Free Postgres is limited to 1 GB and expires after 30 days.