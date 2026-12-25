# Tomato Live — Order Dispatch & Live Tracking Backend

Production-grade food delivery backend built with **Node.js, TypeScript, Express, PostgreSQL (Neon), Redis (Upstash), and BullMQ**.

Handles idempotent order creation, strict order state transitions, signed payment webhooks, high-frequency rider GPS ingestion with 60s offline detection, concurrency-safe async dispatch (zero double assignment, zero capacity breach), realtime SSE tracking with updating ETA, and grounded AI support with tool calls.

---

## Architecture

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] --> API[Express API Server]
  API --> RL[Redis Rate Limiter]
  API --> PG[(PostgreSQL / Neon)]
  API --> RGEO[(Redis GEO + TTL Heartbeat)]
  API -->|enqueue on READY| Q[(BullMQ Queue)]
  Q --> W[Async Dispatch Worker]
  W --> RGEO
  W --> PG
  W -->|30s delayed timeout job| Q
  API -->|publish status & GPS| PS((Redis Pub/Sub Hub))
  RGEO -->|active order ping| PS
  PS --> SSE[GET /api/orders/:id/track SSE]
  API --> AI[POST /api/support/ask Tool Loop]
  AI --> PG
  AI --> RGEO
```

### Module Structure
```text
src/
  config/       # Zod-validated env, PostgreSQL pool (Neon TLS), Redis clients
  db/           # Transactional SQL migration runner
  docs/         # OpenAPI 3.0 specification (/openapi.json & /docs)
  middleware/   # JWT auth, role guards, Zod validation, Redis rate limiter, error envelope
  modules/
    auth/       # register, login, me
    eval/       # POST /api/eval/actors (env-flag gated)
    orders/     # state machine, idempotent order creation, status transitions
    payments/   # raw-body HMAC-SHA256 webhook verification & idempotency
    riders/     # Redis GEO 5s pings, 60s offline heartbeat, offers & accept
    dispatch/   # BullMQ queue, nearest-rider dispatch, timeout & row-locked accept
    tracking/   # Haversine ETA, shared single-socket Redis Pub/Sub multiplexer, SSE
    support/    # Gemini / OpenAI function-calling + grounded fallback + ops delay classifier
  workers/      # BullMQ dispatch worker processor
  app.ts        # Express app composition
  server.ts     # API entrypoint (supports RUN_WORKER_IN_API=true for single deployable)
  worker.ts     # Standalone dispatch worker entrypoint
db/migrations/  # 001_init.sql (schema, triggers, CHECK & partial unique constraints)
scripts/        # verify-all.ts (single-command check) & simulate.ts (G2 load simulator)
tests/          # Vitest unit tests + G1 integration race tests
```

---

## API Contract & Automated Test Hooks

Interactive Swagger UI: **`GET /docs`** (raw JSON: **`GET /openapi.json`**)

| Endpoint | Auth | Notes |
| :--- | :--- | :--- |
| `GET /health` | Public | Checks PostgreSQL + Redis connectivity |
| `POST /api/auth/register` | Public | Registers `customer`, `restaurant`, or `rider` |
| `POST /api/auth/login` | Public | Returns JWT token + profile |
| `GET /api/auth/me` | JWT | Current user profile |
| `POST /api/eval/actors` | Env flag | Gated by `ENABLE_EVAL_HOOKS=true`; returns `{ riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}] }` |
| `POST /api/orders` | JWT (`customer`/`admin`) | Requires `Idempotency-Key` header; returns `id`, `status`, `total` |
| `GET /api/orders/:id` | JWT (owner/admin) | Returns order JSON including `id`, `status`, `total` |
| `POST /api/orders/:id/status` | JWT (role-checked) | Enforces `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (+ cancel rules); enqueues BullMQ dispatch on `READY` |
| `GET /api/orders/:id/track` | JWT (`Bearer` or `?token=`) | SSE stream: initial `snapshot` + live `status`, `assigned`, `payment`, `location` events with door-to-door ETA |
| `POST /api/riders/:id/location` | JWT (`rider`/`admin`) | Single Redis pipeline (`GEOADD` + `SET EX 60` + `HSET` + `SMEMBERS`); silent >60s = offline |
| `GET /api/riders/:id/offers` | JWT (`rider`/`admin`) | Exact shape: `{ "offers": [{ "offer_id", "order_id" }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | JWT (`rider`/`admin`) | Transactional row-locked accept (zero double assign, zero over-capacity) |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Raw body verified with `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw>")>`, replay window + idempotent `event_id` |
| `POST /api/support/ask` | JWT (owner/admin) | Real DB/Redis tool calls (Gemini / OpenAI / grounded fallback) + delay classification |
| `GET /api/support/ops/delays` | JWT (`admin`) | Active order counts grouped by delay reason |

All errors share one consistent envelope:
```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable explanation"
  }
}
```

---

## Setup & Commands

```bash
# 1. Configure environment
cp .env.example .env

# 2. Install dependencies
npm install

# 3. Apply PostgreSQL migrations (works with Neon or local Postgres)
npm run migrate

# 4. Run API & worker separately (or set RUN_WORKER_IN_API=true for single process)
npm run dev
npm run dev:worker

# 5. Build & verify
npm run typecheck
npm run build
npm test                 # offline unit tests
npm run test:integration # G1 concurrency race integration test (requires DB + Redis)
npm run verify           # single-command live end-to-end check (API + worker + DB + Redis + SSE + AI)
npm run simulate         # G2 load simulator (100 moving riders, 200 orders)
```

---

## Environment Variables

| Variable | Default / Required | Purpose |
| :--- | :--- | :--- |
| `DATABASE_URL` | Required | PostgreSQL URL (Neon `?sslmode=require` auto-enables TLS) |
| `REDIS_URL` | Required | Redis TCP URL (Upstash `rediss://...` supported) |
| `JWT_SECRET` | Required | Strong random secret (e.g., 96-char hex) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Exact secret for automated webhook signing tests |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay protection window |
| `ENABLE_EVAL_HOOKS` | `false` (`true` on eval deploy) | Enables `POST /api/eval/actors` |
| `DISPATCH_RADIUS_KM` | `5` | Nearest-rider search radius |
| `OFFER_TIMEOUT_SECONDS` | `30` | Offer acceptance timeout before re-dispatch |
| `RIDER_OFFLINE_SECONDS` | `60` | Rider heartbeat TTL |
| `RUN_WORKER_IN_API` | `false` | Set `true` for single-container deployment (Render/Railway) |
| `RATE_LIMIT_ENABLED` | `true` | Bonus Redis-backed per-actor/IP rate limiter |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Rate limit window |
| `RATE_LIMIT_MAX_REQUESTS` | `180` | Max requests per window per actor/IP |
| `GEMINI_API_KEY` | Optional | Enables Gemini tool-calling in `POST /api/support/ask` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model name |
| `OPENAI_API_KEY` | Optional | Enables OpenAI tool-calling in `POST /api/support/ask` |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model name |

---

## Deployment Checklist (Render / Railway / Fly.io)
- Build command: `npm install && npm run build`
- Start command: `npm run migrate:prod && npm start`
- Set `RUN_WORKER_IN_API=true` (single deployable) or deploy `npm run start:worker` as a second worker service
- Set `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- Set `ENABLE_EVAL_HOOKS=true`
- Generate a strong random `JWT_SECRET`

---

## Walkthrough Notes

1. **How do you prevent double assignment and over-capacity?**
   - Consistent lock ordering inside one PostgreSQL transaction (`delivery_offers → orders → riders`) with `SELECT ... FOR UPDATE`.
   - Atomic conditional updates (`WHERE id = $2 AND rider_id IS NULL`, `WHERE id = $1 AND active_order_count < capacity`).
   - Database-level safety nets: partial unique index `uq_delivery_offers_one_accepted_per_order` (`WHERE status = 'ACCEPTED'`) and `CHECK (active_order_count >= 0 AND active_order_count <= capacity)`.
2. **What happens when a rider accepts after the 30-second timeout?**
   - `acceptOffer` checks `(expires_at > NOW())` using the PostgreSQL clock inside the row lock.
   - If expired, the offer is atomically marked `EXPIRED`, committed, a fresh `dispatch-order` job is enqueued for the next nearest rider, and the client receives `409 OFFER_EXPIRED`.
3. **How do high-frequency (5s) location writes scale?**
   - Every ping uses a **single Redis pipeline round-trip** (`GEOADD` + `SET EX 60` + `HSET` + `EXPIRE` + `SMEMBERS`) with **zero PostgreSQL writes per ping**.
   - Offline riders expire naturally via Redis TTL and are lazily pruned from `riders:geo` during `GEOSEARCH`.
   - SSE clients share a **single Redis Pub/Sub subscriber socket** via an in-memory fan-out hub (`src/modules/tracking/pubsub.ts`).
