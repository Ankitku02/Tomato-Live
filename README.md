# Tomato Live

Backend service for real-time food order dispatch and live delivery tracking.

Built with Node.js, TypeScript, Express, PostgreSQL, Redis, and BullMQ.

- **Live API:** https://tomato-live-9s4z.onrender.com
- **Swagger UI:** https://tomato-live-9s4z.onrender.com/docs
- **Health:** https://tomato-live-9s4z.onrender.com/health
- **Architecture:** [ARCHITECTURE.md](./ARCHITECTURE.md) (system diagram, sequence flow, ER data model, Redis keyspace, and design trade-offs)

---

## Feature Status

| Feature | Status | Notes |
| :--- | :--- | :--- |
| Auth & roles (`customer`, `restaurant`, `rider`, `admin`) | Done | JWT auth, Zod validation, uniform `{ error: { code, message } }` shape |
| OpenAPI docs (`/docs` & `/openapi.json`) | Done | Swagger UI with bearer auth support |
| Order state machine & idempotency | Done | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (+ cancel rules), `Idempotency-Key` replay & payload mismatch check (`409`) |
| Rider location ingestion & offline detection | Done | Redis GEO + 60s TTL heartbeat via single pipeline; silent >60s excluded as offline |
| Async dispatch worker & concurrency safety | Done | BullMQ queue, nearest online rider, 30s timeout re-dispatch, row-locked accept (`delivery_offers → orders → riders`), partial unique index & capacity CHECK |
| Live tracking (SSE) & ETA | Done | `GET /api/orders/:id/track`, shared single-socket Redis Pub/Sub multiplexer, door-to-door Haversine ETA |
| Payment webhook verification | Done | Raw-body HMAC-SHA256 (`X-Signature: t=...,v1=...`), replay window, idempotent `payment_events.event_id` |
| Order support & delay classification | Done | `POST /api/support/ask` with tool calls (`get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `classify_delay_reason`) + admin ops breakdown (`GET /api/support/ops/delays`) |
| Dispatch race integration test | Done | `tests/integration/dispatch-race.test.ts` (20 parallel accepts, capacity skip, timeout expiry) |
| Load simulator script | Done | `scripts/simulate.ts` (defaults: 100 moving riders, 200 orders) |
| Redis rate limiting | Done | Per-actor (or IP) fixed-window limiter with `X-RateLimit-*` headers |
| 2-order route batching | Not built | Single order per offer currently |
| Surge-aware assignment | Not built | Nearest eligible rider currently |

---

## Architecture Overview

```mermaid
flowchart LR
  Client[Customer / Restaurant / Rider] --> API[Express API]
  API --> PG[(PostgreSQL)]
  API --> Redis[(Redis GEO + TTL)]
  API -->|enqueue on READY| Queue[(BullMQ)]
  Queue --> Worker[Dispatch Worker]
  Worker --> Redis
  Worker --> PG
  Worker -->|30s timeout job| Queue
  API -->|publish events| PubSub((Redis Pub/Sub))
  Redis -->|location updates| PubSub
  PubSub --> SSE[SSE /api/orders/:id/track]
```

Full diagrams, ER schema, Redis keys, and trade-offs live in [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Setup

### 1. Environment
Copy [`.env.example`](./.env.example) to `.env` and fill in your values:

```bash
cp .env.example .env
```

Key variables from `.env.example`:

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP server port |
| `DATABASE_URL` | Required | PostgreSQL URL (`?sslmode=require` enables TLS, e.g. Neon) |
| `REDIS_URL` | Required | Redis TCP URL (`rediss://...` supported, e.g. Upstash) |
| `JWT_SECRET` | Required | Strong random secret for signing JWTs |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Secret used to verify `X-Signature` |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Allowed clock drift for webhooks |
| `ENABLE_EVAL_HOOKS` | `false` | Set `true` to enable `POST /api/eval/actors` |
| `DISPATCH_RADIUS_KM` | `5` | Search radius for nearby riders |
| `OFFER_TIMEOUT_SECONDS` | `30` | Timeout before re-offering |
| `RIDER_OFFLINE_SECONDS` | `60` | Heartbeat TTL for online status |
| `RUN_WORKER_IN_API` | `false` | Set `true` to run BullMQ worker inside the API process |
| `RATE_LIMIT_ENABLED` | `true` | Enable Redis rate limiter |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size |
| `RATE_LIMIT_MAX_REQUESTS` | `180` | Max requests per window per actor/IP |
| `GEMINI_API_KEY` | Optional | Enables Gemini tool calling on `/api/support/ask` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model |
| `OPENAI_API_KEY` | Optional | Enables OpenAI tool calling on `/api/support/ask` |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model |

### 2. Dependencies & Database

For local PostgreSQL & Redis via Docker:
```bash
docker compose up -d
```

Install packages and apply migrations:
```bash
npm install
npm run migrate
```

### 3. Run Locally

```bash
npm run dev         # API server on http://localhost:3000
npm run dev:worker  # BullMQ dispatch worker
```

To run both API and worker in one terminal, set `RUN_WORKER_IN_API=true`.

### 4. Commands

| Command | Purpose |
| :--- | :--- |
| `npm run typecheck` | TypeScript type check |
| `npm run build` | Compile `src/` to `dist/` |
| `npm test` | Offline unit tests (state machine, webhook HMAC, ETA, delay classifier) |
| `npm run test:integration` | Concurrent dispatch race tests against configured DB + Redis |
| `npm run verify` | End-to-end smoke check (API + worker + DB + Redis + SSE + support) |
| `npm run simulate` | Load simulator (defaults: 100 moving riders, 200 orders) |
| `npm run migrate` | Run pending SQL migrations in `db/migrations/` |

---

## Test Logins & Actors

No hardcoded static credentials are seeded in the database. Create fresh test accounts in either of two ways:

### Option A: Bulk test actors (fastest — requires `ENABLE_EVAL_HOOKS=true`)
```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```
Returns ready-to-use IDs and signed JWTs:
```json
{
  "riders": [{ "id": "...", "token": "...", "capacity": 2 }],
  "restaurants": [{ "id": "...", "token": "..." }],
  "customers": [{ "id": "...", "token": "..." }]
}
```

### Option B: Standard signup & login
- **Customer:**
  ```bash
  curl -X POST http://localhost:3000/api/auth/register \
    -H "Content-Type: application/json" \
    -d '{"email":"customer@test.local","password":"password123","name":"Test Customer","role":"customer"}'
  ```
- **Restaurant:**
  ```bash
  curl -X POST http://localhost:3000/api/auth/register \
    -H "Content-Type: application/json" \
    -d '{"email":"restaurant@test.local","password":"password123","name":"Test Owner","role":"restaurant","restaurant":{"name":"Spice Kitchen","lat":12.9716,"lng":77.5946}}'
  ```
- **Rider:**
  ```bash
  curl -X POST http://localhost:3000/api/auth/register \
    -H "Content-Type: application/json" \
    -d '{"email":"rider@test.local","password":"password123","name":"Test Rider","role":"rider","rider":{"capacity":2}}'
  ```
- **Login:** `POST /api/auth/login` with `{"email":"...","password":"password123"}`.
- **Admin:** Cannot self-register via the public signup endpoint; promote a user row directly in PostgreSQL (`UPDATE users SET role = 'admin' WHERE email = '...';`) if needed for `GET /api/support/ops/delays`.

---

## Endpoints

Interactive Swagger UI is served at `/docs` (raw OpenAPI JSON at `/openapi.json`).

- `GET /health`
- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- `POST /api/eval/actors` (gated by `ENABLE_EVAL_HOOKS=true`)
- `POST /api/orders` (`Idempotency-Key` header required)
- `GET /api/orders/:id`
- `POST /api/orders/:id/status`
- `GET /api/orders/:id/track` (SSE; accepts `Authorization: Bearer <jwt>` or `?token=<jwt>`)
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers` → `{ "offers": [{ "offer_id", "order_id" }] }`
- `POST /api/riders/:id/offers/:offerId/accept`
- `POST /api/payments/webhook` (`X-Signature: t=<unix>,v1=<hex hmac-sha256>`)
- `POST /api/support/ask`
- `GET /api/support/ops/delays` (`admin` only)

---

## Deployment

- Build: `npm install && npm run build`
- Start: `npm run migrate:prod && npm start`
- Set `RUN_WORKER_IN_API=true` for a single service, or run `npm run start:worker` as a separate worker.
- Set `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, and a strong random `JWT_SECRET`.

---

## AI Usage Log

### In the application (`POST /api/support/ask`)
- Uses LLM function calling (Gemini `gemini-3.5-flash-lite` or OpenAI `gpt-4o-mini`) strictly through 4 read-only tools bound to the authorized `order_id`:
  - `get_order_status`
  - `get_order_timeline`
  - `get_rider_location_and_eta`
  - `classify_delay_reason`
- Tool execution is always scoped to the authenticated caller's `order_id` so prompt input cannot read other orders.
- If no LLM key is configured or the upstream API returns an error (e.g. `503` / rate limit), the service falls back to a deterministic tool-based response built from the exact same live PostgreSQL and Redis reads.

### During development
| Area | How AI was used | How it was verified |
| :--- | :--- | :--- |
| Scaffolding & config | Generated initial TypeScript Express structure, `tsconfig.json`, `docker-compose.yml`, and `.env.example` | `npm run typecheck`, `npm run build` |
| Schema & migrations | Drafted `db/migrations/001_init.sql` (constraints, partial unique indexes, triggers) and `src/db/migrate.ts` | Applied cleanly on Neon PostgreSQL (`npm run migrate`) |
| Core modules & tests | Drafted auth, orders state machine, HMAC webhook verifier, Redis GEO helper, BullMQ dispatch worker, SSE Pub/Sub multiplexer, support tool loop, and OpenAPI spec | `npm test` (13 unit tests) + live `npm run verify` (16/16 checks against Neon, Upstash, BullMQ, SSE, and Gemini) |
| Bug caught & fixed during testing | Live SSE test exposed an ETA mismatch between `snapshot` (`rider → pickup → drop`) and `location` (`rider → pickup` only); medium simulation (`20 riders, 40 orders`) exposed burst orders piling onto one rider because pending offers were not counted against capacity | Updated `riders.geo.ts` / `riders.routes.ts` for consistent door-to-door ETA, and updated `dispatch.service.ts` to count in-flight pending offers (`active_order_count + pending_offers < capacity`); re-running the simulation improved completion from `20/40 (91.8s)` to `40/40 (40s)` with `0` double assignments and `0` capacity breaches |
| Documentation | Drafted `README.md`, `ARCHITECTURE.md`, and OpenAPI spec | Reviewed against actual schema, routes, and env config |
