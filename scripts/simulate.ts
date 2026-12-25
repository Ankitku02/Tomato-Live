import crypto from 'crypto';
import http from 'http';
import { createApp } from '../src/app';
import { closeDatabase, query } from '../src/config/db';
import { env } from '../src/config/env';
import { closeRedis, redis } from '../src/config/redis';
import { closeDispatchQueue } from '../src/modules/dispatch/dispatch.queue';
import { orderPubSubHub } from '../src/modules/tracking/pubsub';
import { startDispatchWorker } from '../src/workers/dispatch.worker';

const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS ?? 40);
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const RIDER_CAPACITY = Number(process.env.SIM_CAPACITY ?? 2);
const CONCURRENCY = Number(process.env.SIM_CONCURRENCY ?? 15);
const EXTERNAL_BASE_URL = process.env.SIM_BASE_URL?.trim() || '';

function signWebhook(raw: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${ts}.${raw}`, 'utf8')
    .digest('hex');
  return `t=${ts},v1=${v1}`;
}

async function reqJson<T = any>(base: string, path: string, init: RequestInit = {}) {
  const r = await fetch(`${base}${path}`, init);
  const body = (await r.json().catch(() => ({}))) as T;
  return { status: r.status, body };
}

async function runPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx;
      idx += 1;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const startTime = Date.now();
  let server: http.Server | null = null;
  let worker: ReturnType<typeof startDispatchWorker> | null = null;
  let base = EXTERNAL_BASE_URL;

  if (!base) {
    const app = createApp();
    worker = startDispatchWorker();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  console.log(
    `Starting simulator against ${base}: ${NUM_RIDERS} riders (cap=${RIDER_CAPACITY}), ${NUM_RESTAURANTS} restaurants, ${NUM_ORDERS} orders`,
  );

  const createdRiderIds: string[] = [];
  const createdOrderIds: string[] = [];

  try {
    const center = { lat: 12.9716, lng: 77.5946 };
    const actors = await reqJson<{
      riders: { id: string; token: string; capacity: number }[];
      restaurants: { id: string; token: string }[];
      customers: { id: string; token: string }[];
    }>(base, '/api/eval/actors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: NUM_RIDERS,
        restaurants: NUM_RESTAURANTS,
        customers: NUM_CUSTOMERS,
        near: center,
        rider_capacity: RIDER_CAPACITY,
      }),
    });

    if (actors.status !== 201) {
      throw new Error(`Eval actors failed: HTTP ${actors.status}`);
    }

    const { riders, restaurants, customers } = actors.body;
    createdRiderIds.push(...riders.map((r) => r.id));

    // Seed moving rider coordinates in parallel
    const riderPositions = riders.map(() => ({
      lat: center.lat + (Math.random() - 0.5) * 0.02,
      lng: center.lng + (Math.random() - 0.5) * 0.02,
    }));

    const pushAllRiderPings = async () => {
      await runPool(riders, CONCURRENCY, async (rider, i) => {
        riderPositions[i].lat += (Math.random() - 0.5) * 0.0008;
        riderPositions[i].lng += (Math.random() - 0.5) * 0.0008;
        await reqJson(base, `/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify(riderPositions[i]),
        });
      });
    };

    await pushAllRiderPings();
    console.log(`All ${NUM_RIDERS} riders online with initial GPS pings.`);

    // Periodically move riders while orders are being dispatched
    const pingTimer = setInterval(() => {
      void pushAllRiderPings().catch(() => undefined);
    }, 5000);

    // Create, pay, accept, and mark READY for all orders
    const orderIndices = Array.from({ length: NUM_ORDERS }, (_, i) => i);
    let createdCount = 0;

    await runPool(orderIndices, CONCURRENCY, async (_, i) => {
      const cust = customers[i % customers.length];
      const rest = restaurants[i % restaurants.length];
      const total = 150 + (i % 5) * 50;

      const o = await reqJson<{ id: string }>(base, '/api/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cust.token}`,
          'Idempotency-Key': `sim-${Date.now()}-${i}-${crypto.randomBytes(3).toString('hex')}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: 'Combo Meal', qty: 1, price: total }],
          total,
        }),
      });

      if (o.status !== 201 || !o.body.id) return;
      const orderId = o.body.id;
      createdOrderIds.push(orderId);
      createdCount += 1;

      const raw = JSON.stringify({
        id: `sim_evt_${orderId}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: total },
      });
      await reqJson(base, '/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(raw) },
        body: raw,
      });

      await reqJson(base, `/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });

      await reqJson(base, `/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
    });

    console.log(`Created & marked READY: ${createdCount}/${NUM_ORDERS} orders. Polling offers & accepting...`);

    // Accept offers and complete deliveries for up to 35 seconds
    let acceptedCount = 0;
    let deliveredCount = 0;
    const deadline = Date.now() + 35_000;

    while (Date.now() < deadline && deliveredCount < createdCount) {
      let madeProgress = false;
      await runPool(riders, CONCURRENCY, async (rider) => {
        const res = await reqJson<{ offers: { offer_id: string; order_id: string }[] }>(
          base,
          `/api/riders/${rider.id}/offers`,
          { headers: { Authorization: `Bearer ${rider.token}` } },
        );
        for (const offer of res.body.offers ?? []) {
          const acc = await reqJson(base, `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          if (acc.status === 200) {
            madeProgress = true;
            acceptedCount += 1;
            await reqJson(base, `/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            const del = await reqJson(base, `/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (del.status === 200) {
              deliveredCount += 1;
            }
          }
        }
      });
      if (!madeProgress) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    clearInterval(pingTimer);

    // Verify invariants directly in PostgreSQL
    const doubleAssign = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM (
         SELECT order_id FROM delivery_offers
         WHERE status = 'ACCEPTED' AND order_id = ANY($1::uuid[])
         GROUP BY order_id
         HAVING COUNT(*) > 1
       ) t`,
      [createdOrderIds],
    );
    const overCapacity = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM riders
       WHERE id = ANY($1::uuid[]) AND active_order_count > capacity`,
      [createdRiderIds],
    );

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log('\n=== Simulation Report ===');
    console.log({
      elapsedSeconds: Number(elapsedSec),
      ordersCreatedReady: createdCount,
      offersAccepted: acceptedCount,
      ordersDelivered: deliveredCount,
      doubleAssignments: Number(doubleAssign.rows[0].cnt),
      capacityBreaches: Number(overCapacity.rows[0].cnt),
    });

    if (Number(doubleAssign.rows[0].cnt) > 0 || Number(overCapacity.rows[0].cnt) > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (process.env.SIM_KEEP_DATA !== 'true') {
      if (createdOrderIds.length > 0) {
        await query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]).catch(() => undefined);
      }
      await query("DELETE FROM users WHERE email LIKE 'eval-%@tomato.local'").catch(() => undefined);
      if (createdRiderIds.length > 0 && redis.status === 'ready') {
        await redis.zrem('riders:geo', ...createdRiderIds).catch(() => undefined);
        const keys = createdRiderIds.flatMap((id) => [
          `rider:alive:${id}`,
          `rider:loc:${id}`,
          `rider:active_orders:${id}`,
        ]);
        await redis.del(...keys).catch(() => undefined);
      }
    }
    server?.close();
    await worker?.close().catch(() => undefined);
  }
}

main()
  .catch((err) => {
    console.error('Simulation failed:', err);
    process.exitCode = 1;
  })
  .finally(() =>
    Promise.allSettled([orderPubSubHub.close(), closeDispatchQueue(), closeDatabase(), closeRedis()]).then(
      () => process.exit(process.exitCode ?? 0),
    ),
  );
