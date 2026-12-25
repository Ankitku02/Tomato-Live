# Tomato Live

Backend service for real-time food order dispatch and live delivery tracking.

Built with Node.js, TypeScript, Express, PostgreSQL, Redis, and BullMQ.

## What's Inside

- **Auth & Roles** (`customer`, `restaurant`, `rider`, `admin`) with JWT and Zod request validation.
- **Orders & State Machine** — idempotent `POST /api/orders` (`Idempotency-Key`), strict lifecycle transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules), audit log in `order_events`.
- **Payments Webhook** — raw-body HMAC-SHA256 verification (`X-Signature: t=...,v1=...`), timestamp tolerance window against replays, and idempotent event handling via `payment_events.event_id`.
- **Rider Locations** — high-frequency GPS pings written to Redis GEO + 60s TTL heartbeat key via a single pipeline (no Postgres write per ping). Riders silent for 60s are excluded as offline.
- **Async Dispatch Worker** — when an order moves to `READY`, a job is pushed to BullMQ (`order-dispatch`). The worker finds the nearest online rider with spare capacity, creates a 30s offer, and schedules a delayed timeout job to move on to the next rider if unanswered.
- **Live Tracking (SSE)** — `GET /api/orders/:id/track` streams an initial snapshot plus live status, assignment, payment, and location events with door-to-door ETA (`rider → pickup → drop`, then `rider → drop`). All SSE clients share a single Redis Pub/Sub subscriber socket.
- **Order Support** — `POST /api/support/ask` reads real DB/Redis state through tools (`get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `classify_delay_reason`) using Gemini or OpenAI function calling, with a deterministic tool-based fallback when no LLM key is set or an upstream call fails.
- **Rate Limiting** — Redis-backed per-actor (or IP) fixed-window limiter with standard `X-RateLimit-*` headers.
- **API Docs** — Swagger UI at `/docs` and OpenAPI JSON at `/openapi.json`.

## Architecture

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

## Key Design Decisions

### Preventing double assignment and over-capacity
Accepting an offer runs in a single PostgreSQL transaction with a fixed lock order (`delivery_offers → orders → riders`) using `SELECT ... FOR UPDATE`, followed by conditional updates (`WHERE rider_id IS NULL` and `WHERE active_order_count < capacity`). On top of that, the schema enforces:
- Partial unique index `uq_delivery_offers_one_accepted_per_order` on `delivery_offers (order_id) WHERE status = 'ACCEPTED'`
- Check constraint `active_order_count >= 0 AND active_order_count <= capacity` on `riders`

### Late accepts after timeout
`acceptOffer` evaluates `expires_at > NOW()` using PostgreSQL's clock inside the row lock. If the offer has expired, it marks the offer `EXPIRED`, commits that change, re-enqueues dispatch for the next nearest rider, and returns `409 OFFER_EXPIRED`.

### Scaling location pings
Each `POST /api/riders/:id/location` call runs one Redis pipeline (`GEOADD`, `SET ... EX 60`, `HSET`, `EXPIRE`, `SMEMBERS`) with no Postgres write on the hot path. Inactive riders drop off automatically when their heartbeat key expires and get pruned from `riders:geo` during searches.

### Keeping SSE connections cheap
Instead of opening a Redis subscriber connection per client, `src/modules/tracking/pubsub.ts` keeps one subscriber socket per process and fans out messages in memory to connected SSE responses.

## Local Setup

```bash
cp .env.example .env
npm install
npm run migrate
```

For local Postgres & Redis with Docker:
```bash
docker compose up -d
```

For managed cloud instances (Neon / Upstash), set `DATABASE_URL` (`?sslmode=require`) and `REDIS_URL` (`rediss://...`) in `.env`.

### Running

```bash
npm run dev         # API server (port 3000)
npm run dev:worker  # BullMQ dispatch worker
```

To run both in a single process, set `RUN_WORKER_IN_API=true`.

## Commands

| Command | What it does |
| :--- | :--- |
| `npm run typecheck` | TypeScript type check |
| `npm run build` | Compile `src/` to `dist/` |
| `npm test` | Offline unit tests (state machine, webhook HMAC, ETA, delay classifier) |
| `npm run test:integration` | Concurrent dispatch race tests against configured DB + Redis |
| `npm run verify` | End-to-end smoke check (API + worker + DB + Redis + SSE + support) |
| `npm run simulate` | Load simulator (defaults: 100 moving riders, 200 orders) |
| `npm run migrate` | Run pending SQL migrations in `db/migrations/` |

## Endpoints

Full schemas and interactive testing are available at `/docs`.

- `GET /health`
- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- `POST /api/eval/actors` (enabled when `ENABLE_EVAL_HOOKS=true`)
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

All error responses use the same shape:
```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Details"
  }
}
```

## Environment Variables

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP server port |
| `DATABASE_URL` | Required | PostgreSQL connection string |
| `REDIS_URL` | Required | Redis connection string (`rediss://` supported) |
| `JWT_SECRET` | Required | Random secret for JWT signing |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Secret used to verify `X-Signature` |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Allowed clock drift for webhooks |
| `ENABLE_EVAL_HOOKS` | `false` | Enables `POST /api/eval/actors` |
| `DISPATCH_RADIUS_KM` | `5` | Search radius for nearby riders |
| `OFFER_TIMEOUT_SECONDS` | `30` | Timeout before re-offering |
| `RIDER_OFFLINE_SECONDS` | `60` | Heartbeat TTL for online status |
| `RUN_WORKER_IN_API` | `false` | Run BullMQ worker inside API process |
| `RATE_LIMIT_ENABLED` | `true` | Enable Redis rate limiter |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size |
| `RATE_LIMIT_MAX_REQUESTS` | `180` | Max requests per window per actor/IP |
| `GEMINI_API_KEY` | Optional | Enables Gemini tool calling on `/api/support/ask` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model |
| `OPENAI_API_KEY` | Optional | Enables OpenAI tool calling on `/api/support/ask` |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model |

## Deployment

- Build: `npm install && npm run build`
- Start: `npm run migrate:prod && npm start`
- Set `RUN_WORKER_IN_API=true` for a single service, or run `npm run start:worker` separately.
- Set `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, and a strong random `JWT_SECRET`.
