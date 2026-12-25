# Architecture

This document covers how Tomato Live is put together, how data is modeled across PostgreSQL and Redis, and the trade-offs made in the current implementation.

## 1. System Diagram

```mermaid
flowchart LR
  subgraph Clients
    Cust[Customer]
    Rest[Restaurant]
    Rider[Rider]
    PayGW[Payment Provider]
  end

  subgraph App["Tomato Live (Node.js + Express + TS)"]
    API[HTTP API]
    RL[Redis Rate Limiter]
    Worker["BullMQ Dispatch Worker"]
    Hub["Pub/Sub Multiplexer (1 subscriber socket)"]
    SSE["SSE Stream /api/orders/:id/track"]
    Support["Support Tool Loop (Gemini / OpenAI / fallback)"]
  end

  subgraph Data
    PG[("PostgreSQL (Neon)")]
    RGEO[("Redis GEO + TTL Keys")]
    Queue[("BullMQ Queue (order-dispatch)")]
    PS(("Redis Pub/Sub"))
  end

  Cust --> RL
  Rest --> RL
  Rider --> RL
  PayGW -->|"raw JSON + X-Signature"| API
  RL --> API

  API -->|"orders, state, payments, idempotency"| PG
  API -->|"GPS pipeline (5s pings)"| RGEO
  API -->|"enqueue on READY"| Queue
  API -->|"status/payment/assign events"| PS
  RGEO -->|"active order location + ETA"| PS

  Queue --> Worker
  Worker -->|"GEOSEARCH + MGET alive"| RGEO
  Worker -->|"create offer / expire / retry"| PG
  Worker -->|"delayed 30s timeout job"| Queue
  Worker --> PS

  PS --> Hub
  Hub --> SSE
  SSE --> Cust

  API --> Support
  Support --> PG
  Support --> RGEO
```

The API and dispatch worker have separate entrypoints (`src/server.ts` and `src/worker.ts`) so they can scale independently. For single-service deployments, `RUN_WORKER_IN_API=true` starts the worker inside the API process while still routing all dispatch work through BullMQ.

### Dispatch & Offer Acceptance Flow

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant API as Express API
  participant Q as BullMQ Queue
  participant W as Dispatch Worker
  participant Redis as Redis GEO
  participant PG as PostgreSQL
  participant Rider as Rider

  R->>API: POST /api/orders/:id/status { status: READY }
  API->>PG: Lock order, update status=READY, insert order_events
  API->>Q: Enqueue dispatch-order job
  API-->>R: 200 OK (returns immediately)

  Q->>W: Deliver dispatch-order job
  W->>Redis: GEOSEARCH + MGET rider:alive:*
  W->>PG: Check active_order_count < capacity, skip previously offered riders
  W->>PG: Lock order + rider, insert PENDING offer (expires in 30s)
  W->>Q: Enqueue offer-timeout job (delay: 30s)

  alt Rider accepts within 30s
    Rider->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: Lock offer -> order -> rider (fixed order)
    API->>PG: Verify PENDING, expires_at > NOW(), rider_id IS NULL, capacity
    API->>PG: Mark ACCEPTED, assign order, increment active_order_count, expire sibling offers
    API->>Redis: SADD rider:active_orders:<riderId> <orderId>
    API-->>Rider: 200 OK
  else Timeout expires first
    Q->>W: Deliver offer-timeout job
    W->>PG: Mark PENDING offer EXPIRED
    W->>Q: Enqueue next dispatch-order job
  end
```

### Order State Machine

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant/admin (payment SUCCEEDED required)
  PLACED --> CANCELLED: customer/restaurant/admin
  ACCEPTED --> READY: restaurant/admin (enqueues dispatch)
  ACCEPTED --> CANCELLED: customer/restaurant/admin
  READY --> PICKED_UP: assigned rider/admin
  READY --> CANCELLED: restaurant/admin (releases capacity if assigned)
  PICKED_UP --> DELIVERED: assigned rider/admin (releases capacity)
  DELIVERED --> [*]
  CANCELLED --> [*]
```

---

## 2. Data Model

### PostgreSQL Schema (`db/migrations/001_init.sql`)

```mermaid
erDiagram
  users ||--o{ restaurants : owns
  users ||--o| riders : "profile for"
  users ||--o{ orders : places
  users ||--o{ idempotency_keys : scopes
  restaurants ||--o{ orders : fulfills
  riders ||--o{ orders : "assigned to"
  riders ||--o{ delivery_offers : receives
  orders ||--o{ order_events : logs
  orders ||--o{ delivery_offers : generates
  orders ||--o{ payment_events : settles

  users {
    uuid id PK
    text email UK
    text password_hash
    text name
    text role "customer|restaurant|rider|admin"
    timestamptz created_at
    timestamptz updated_at
  }

  restaurants {
    uuid id PK
    uuid owner_user_id FK
    text name
    double lat
    double lng
    timestamptz created_at
  }

  riders {
    uuid id PK
    uuid user_id FK, UK
    int capacity "CHECK 1..10"
    int active_order_count "CHECK 0..capacity"
    bool is_online
    double last_lat
    double last_lng
    timestamptz last_seen_at
  }

  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK
    text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
    text payment_status "PENDING|SUCCEEDED|FAILED|REFUNDED"
    numeric total
    jsonb items
    double pickup_lat
    double pickup_lng
    double drop_lat
    double drop_lng
    text delay_reason
    int version
    timestamptz placed_at
    timestamptz accepted_at
    timestamptz ready_at
    timestamptz assigned_at
    timestamptz picked_up_at
    timestamptz delivered_at
    timestamptz cancelled_at
  }

  order_events {
    bigint id PK
    uuid order_id FK
    text event_type
    text from_status
    text to_status
    uuid actor_id FK
    text actor_role
    jsonb metadata
    timestamptz created_at
  }

  delivery_offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING|ACCEPTED|EXPIRED|REJECTED"
    int attempt_no
    double distance_km
    timestamptz expires_at
    timestamptz responded_at
  }

  idempotency_keys {
    bigint id PK
    text idempotency_key
    uuid user_id FK
    text method
    text path
    text request_hash
    int response_status
    jsonb response_body
  }

  payment_events {
    bigint id PK
    text event_id UK
    text event_type
    uuid order_id FK
    numeric amount
    jsonb payload
    timestamptz processed_at
  }
```

#### Critical Database Constraints & Indexes
- `delivery_offers` partial unique index `uq_delivery_offers_one_accepted_per_order` on `(order_id) WHERE status = 'ACCEPTED'` — makes double assignment impossible even if application locking were bypassed.
- `delivery_offers` partial unique index `uq_delivery_offers_one_pending_per_order_rider` on `(order_id, rider_id) WHERE status = 'PENDING'` — avoids duplicate active offers to the same rider for one order.
- `riders` check constraint `active_order_count >= 0 AND active_order_count <= capacity` — prevents over-capacity at the storage layer.
- `idempotency_keys` unique constraint on `(idempotency_key, user_id, method, path)` — scopes idempotency cleanly per user and endpoint while storing `request_hash` to reject key reuse with a mismatched payload (`409`).
- `payment_events` unique constraint on `event_id` — webhook retries hit `ON CONFLICT (event_id) DO NOTHING` and return `200` without reapplying state changes.
- `orders` partial index `idx_orders_ready_unassigned` on `(ready_at ASC) WHERE status = 'READY' AND rider_id IS NULL`.

### Redis Keyspace

| Key / Channel | Type | TTL | Purpose |
| :--- | :--- | :--- | :--- |
| `riders:geo` | Sorted Set (GEO) | None (pruned on search) | Spatial index of rider positions for `GEOSEARCH` |
| `rider:alive:<riderId>` | String (`"1"`) | `60s` (`RIDER_OFFLINE_SECONDS`) | Heartbeat; expiry marks rider offline |
| `rider:loc:<riderId>` | Hash (`lat`, `lng`, `updated_at`) | `max(2 * TTL, 120s)` | Cached latest coordinates for ETA snapshots |
| `rider:active_orders:<riderId>` | Set of `orderId` | None (added on accept, removed on deliver/cancel) | Avoids DB lookup when an idle rider sends a GPS ping |
| `ratelimit:<actorOrIp>:<bucket>` | Counter (Integer) | `window + 5s` | Fixed-window rate limiting |
| `order:<orderId>:events` | Pub/Sub channel | Ephemeral | Real-time status, payment, assignment, and location fan-out |
| `rider:<riderId>:offers` | Pub/Sub channel | Ephemeral | Best-effort offer alert channel for rider clients |
| `bull:order-dispatch:*` | BullMQ structures | Managed by BullMQ | Async dispatch & delayed 30s timeout jobs |

---

## 3. Trade-offs

| Decision | Benefit | Cost / Limitation | How We'd Evolve It |
| :--- | :--- | :--- | :--- |
| **Redis GEO + TTL instead of PostGIS for live pings** | High-frequency 5s pings take one Redis pipeline round-trip with zero Postgres write amplification. Offline detection is free via TTL expiration. | Redis state is volatile; historical breadcrumbs aren't kept long-term. Stale members linger in `riders:geo` until the next `GEOSEARCH` prunes them. | Add an async batch flusher to TimescaleDB / PostGIS if route history, heatmaps, or replay analytics are needed. |
| **PostgreSQL row locks over Redis distributed locks for dispatch** | Assignment, offer expiry, sibling offer expiration, capacity increment, and event logging commit in one ACID transaction backed by partial unique indexes and CHECK constraints. Zero split-brain risk. | Slightly higher write contention per hot order/rider row under extreme concurrency compared to pure in-memory locks. | Acceptable at 50k orders/day (~0.6 orders/sec average, bursty during meal peaks). Keep lock hold times minimal and never call Redis/HTTP while holding a DB lock. |
| **Single-offer sequential dispatch (30s timeout)** | Simple, predictable rider UX and avoids spamming multiple riders with the same order. | Worst-case assignment latency grows if several nearby riders ignore offers back-to-back (30s × attempts). | Reduce timeout window, rank riders by pickup ETA + acceptance rate, or fan out to top-k riders with first-accept-wins (the DB unique index already supports that safely). |
| **SSE over WebSockets for live tracking** | Tracking is strictly server-to-client, so SSE works over plain HTTP, handles reconnection cleanly, and avoids WebSocket upgrade/state complexity. | Unidirectional (rider pings still use HTTP `POST`). Native browser `EventSource` cannot set custom headers, so `?token=` query auth is supported as an option. | Add a WebSocket gateway only if bidirectional real-time chat or rider telemetry multiplexing is required. |
| **Single-socket Redis Pub/Sub multiplexer** | Hundreds of SSE clients on one Node process share a single Redis subscriber connection (important for managed Redis connection limits). | In-memory fan-out is per Node process; each API replica maintains its own subscriber socket. | Already scales horizontally across replicas because Redis Pub/Sub broadcasts to every subscribed replica. |
| **Fixed-window rate limiting in Redis** | Simple atomic `INCR` + `EXPIRE` pipeline; fails open on transient Redis errors so outages don't drop legitimate traffic. | Allows up to 2× burst right across a window boundary. | Switch to a Lua-backed sliding window or token bucket if strict burst smoothing is needed. |
| **Haversine + fixed 24 km/h ETA** | Deterministic, zero external API cost, sub-millisecond calculation on every GPS ping. | Ignores road geometry, turn restrictions, traffic, and restaurant prep time variance. | Plug in a routing engine (OSRM / Google Routes) cached per leg and blend with per-restaurant historical prep time. |
| **Direct tool-calling with deterministic fallback** | Answers on `/api/support/ask` are always grounded in live DB/Redis reads. If `GEMINI_API_KEY` / `OPENAI_API_KEY` is unset or upstream returns 5xx/rate limits, the endpoint still responds accurately instead of failing. | Fallback phrasing is template-based rather than conversational. | Add structured caching/retries for upstream LLM calls and move delay thresholds to per-city ops config. |
| **In-memory `expires_at` check against DB clock** | Avoids clock skew bugs between API/worker containers; `acceptOffer` checks `(expires_at > NOW())` on PostgreSQL directly. | Requires the DB clock to be the single source of truth (already true on managed Postgres). | Already safe across multi-instance deployments. |
| **Single deployable option (`RUN_WORKER_IN_API=true`)** | Easy low-cost deployment on single-container hosts without losing async queue separation. | API HTTP traffic and dispatch worker share CPU/memory in that mode. | Deploy `src/worker.ts` as its own scaled worker process once load grows. |
