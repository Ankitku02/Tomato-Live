# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for real-time food order dispatch, rider location ingestion, live tracking (SSE), payment webhooks, and grounded AI support.

## Tech Stack
- **Runtime & Framework:** Node.js + TypeScript + Express
- **Database:** PostgreSQL (transactional state, concurrency-safe dispatch, idempotency)
- **Cache / Geo / Queue / PubSub:** Redis + BullMQ

## Project Structure
```text
src/
  config/       # env, PostgreSQL pool, Redis clients
  middleware/   # global error handler, auth & validation (upcoming)
  modules/      # auth, orders, riders, dispatch, payments, tracking, support, eval
  workers/      # async dispatch worker processors
  app.ts        # Express app setup
  server.ts     # API server entrypoint
  worker.ts     # Dispatch worker entrypoint
db/migrations/  # SQL schema migrations
scripts/        # simulator & utility scripts
```

## Quick Start (Step 1)
1. Copy env variables:
   ```bash
   cp .env.example .env
   ```
2. Configure PostgreSQL & Redis (choose one):
   - **Cloud (Neon + Upstash):** Put your Neon `DATABASE_URL` (`?sslmode=require`) and Upstash `REDIS_URL` (`rediss://...`) in `.env`.
   - **Local Docker:**
     ```bash
     docker compose up -d
     ```
3. Install dependencies:
   ```bash
   npm install
   ```
4. Run database migrations:
   ```bash
   npm run migrate
   ```
5. Run API & worker:
   ```bash
   npm run dev
   npm run dev:worker
   ```
6. Check health endpoint:
   ```bash
   curl http://localhost:3000/health
   ```
