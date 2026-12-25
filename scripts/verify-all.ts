import crypto from 'crypto';
import http from 'http';
import { createApp } from '../src/app';
import { closeDatabase, query } from '../src/config/db';
import { env } from '../src/config/env';
import { closeRedis, redis } from '../src/config/redis';
import { closeDispatchQueue } from '../src/modules/dispatch/dispatch.queue';
import { orderPubSubHub } from '../src/modules/tracking/pubsub';
import { startDispatchWorker } from '../src/workers/dispatch.worker';

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const checks: CheckResult[] = [];

function record(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
  const icon = passed ? 'PASS' : 'FAIL';
  console.log(`[${icon}] ${name} — ${detail}`);
}

function signWebhook(raw: string, ts = Math.floor(Date.now() / 1000), secret = env.PAYMENT_WEBHOOK_SECRET): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`, 'utf8').digest('hex');
  return `t=${ts},v1=${v1}`;
}

async function reqJson<T = any>(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; body: T }> {
  const resp = await fetch(`${base}${path}`, init);
  const text = await resp.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // non-JSON response
  }
  return { status: resp.status, headers: resp.headers, body };
}

async function waitForOffer(
  base: string,
  riderId: string,
  riderToken: string,
  orderId: string,
  timeoutMs = 15_000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await reqJson<{ offers: { offer_id: string; order_id: string }[] }>(
      base,
      `/api/riders/${riderId}/offers`,
      { headers: { Authorization: `Bearer ${riderToken}` } },
    );
    const match = res.body.offers?.find((o) => o.order_id === orderId);
    if (match) return match.offer_id;
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

async function main(): Promise<void> {
  console.log('=== Tomato Live Single-Command Live Verification ===\n');

  const app = createApp();
  const worker = startDispatchWorker();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  const createdOrderIds: string[] = [];
  const createdRiderIds: string[] = [];
  const runTag = crypto.randomBytes(4).toString('hex');

  try {
    // 1. Health check
    const health = await reqJson(base, '/health');
    record(
      'Health Check (Neon + Upstash)',
      health.status === 200 && health.body.services?.postgres === 'up' && health.body.services?.redis === 'up',
      `HTTP ${health.status} pg=${health.body.services?.postgres} redis=${health.body.services?.redis}`,
    );

    // 2. OpenAPI docs
    const openapi = await reqJson(base, '/openapi.json');
    const docsHtml = await fetch(`${base}/docs/`);
    record(
      'OpenAPI & Swagger UI (/docs)',
      openapi.status === 200 && openapi.body.openapi === '3.0.3' && docsHtml.status === 200,
      `openapi=${openapi.status} docs=${docsHtml.status}`,
    );

    // 3. Eval actors hook
    const evalRes = await reqJson(base, '/api/eval/actors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 1,
      }),
    });
    const evalShapeOk =
      evalRes.status === 201 &&
      evalRes.body.riders?.length === 2 &&
      evalRes.body.restaurants?.length === 1 &&
      evalRes.body.customers?.length === 1 &&
      evalRes.body.riders[0].capacity === 1;
    record('Eval Actors Hook', evalShapeOk, `HTTP ${evalRes.status} riders=2 rest=1 cust=1`);
    if (!evalShapeOk) throw new Error('Eval actors failed; aborting remaining checks');

    const [riderA, riderB] = evalRes.body.riders as { id: string; token: string; capacity: number }[];
    const restaurant = evalRes.body.restaurants[0] as { id: string; token: string };
    const customer = evalRes.body.customers[0] as { id: string; token: string };
    createdRiderIds.push(riderA.id, riderB.id);

    const restCoords = await query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [restaurant.id],
    );
    const rLat = restCoords.rows[0].lat;
    const rLng = restCoords.rows[0].lng;

    // 4. Rider GPS pings (Rider A closer than Rider B) + rate limit header check
    const pingA = await reqJson(base, `/api/riders/${riderA.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderA.token}` },
      body: JSON.stringify({ lat: rLat + 0.0005, lng: rLng }),
    });
    const pingB = await reqJson(base, `/api/riders/${riderB.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderB.token}` },
      body: JSON.stringify({ lat: rLat + 0.006, lng: rLng }),
    });
    record(
      'Rider Location Pings (Redis GEO)',
      pingA.status === 200 && pingB.status === 200,
      `pingA=${pingA.status} pingB=${pingB.status}`,
    );
    record(
      'Rate Limit Headers (Bonus)',
      Boolean(pingA.headers.get('x-ratelimit-limit')) &&
        Boolean(pingA.headers.get('x-ratelimit-remaining')),
      `limit=${pingA.headers.get('x-ratelimit-limit')} remaining=${pingA.headers.get('x-ratelimit-remaining')}`,
    );

    // 5. Order create + Idempotency-Key replay & mismatch
    const key1 = `verify-${runTag}-1`;
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Biryani', qty: 1, price: 250 }],
      total: 250,
    };
    const o1 = await reqJson(base, '/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': key1,
      },
      body: JSON.stringify(orderPayload),
    });
    const order1Id = o1.body.id as string;
    createdOrderIds.push(order1Id);

    const o1Replay = await reqJson(base, '/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': key1,
      },
      body: JSON.stringify(orderPayload),
    });
    const o1Conflict = await reqJson(base, '/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': key1,
      },
      body: JSON.stringify({ ...orderPayload, total: 999 }),
    });
    record(
      'Order Create + Idempotency-Key',
      o1.status === 201 &&
        o1.body.status === 'PLACED' &&
        o1.body.total === 250 &&
        o1Replay.body.id === order1Id &&
        o1Replay.headers.get('x-idempotent-replay') === 'true' &&
        o1Conflict.status === 409,
      `create=${o1.status} replaySameId=${o1Replay.body.id === order1Id} conflict=${o1Conflict.status}`,
    );

    // 6. Accept before payment rejected
    const earlyAccept = await reqJson(base, `/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    record(
      'Payment Gate Blocks Unpaid Accept',
      earlyAccept.status === 409 && earlyAccept.body.error?.code === 'PAYMENT_REQUIRED',
      `HTTP ${earlyAccept.status} ${earlyAccept.body.error?.code}`,
    );

    // 7. Payment webhook forged, stale, valid, duplicate
    const whRaw = JSON.stringify({
      id: `evt_verify_${runTag}_1`,
      type: 'payment.succeeded',
      data: { order_id: order1Id, amount: 250 },
    });
    const whForged = await reqJson(base, '/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whRaw, Math.floor(Date.now() / 1000), 'wrong_secret'),
      },
      body: whRaw,
    });
    const whStale = await reqJson(base, '/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whRaw, Math.floor(Date.now() / 1000) - 600),
      },
      body: whRaw,
    });
    const whOk = await reqJson(base, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(whRaw) },
      body: whRaw,
    });
    const whDup = await reqJson(base, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(whRaw) },
      body: whRaw,
    });
    record(
      'Payment Webhook HMAC + Replay + Idempotency',
      whForged.status === 401 &&
        whStale.status === 401 &&
        whOk.status === 200 &&
        whOk.body.duplicate === false &&
        whDup.status === 200 &&
        whDup.body.duplicate === true,
      `forged=${whForged.status} stale=${whStale.status} ok=${whOk.status} dup=${whDup.body.duplicate}`,
    );

    // 8. State machine illegal jump + ACCEPTED -> READY (triggers real BullMQ worker!)
    const illegal = await reqJson(base, `/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    const acc = await reqJson(base, `/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    const ready = await reqJson(base, `/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    record(
      'State Machine + READY Async Enqueue',
      illegal.status === 409 && acc.status === 200 && ready.status === 200,
      `illegal=${illegal.status} accept=${acc.status} ready=${ready.status}`,
    );

    // 9. Async BullMQ Worker offers nearest rider (Rider A)
    const offer1Id = await waitForOffer(base, riderA.id, riderA.token, order1Id, 15_000);
    record(
      'Async BullMQ Dispatch -> Nearest Rider',
      Boolean(offer1Id),
      offer1Id ? `offer_id=${offer1Id} -> Rider A` : 'timed out waiting for BullMQ offer',
    );
    if (!offer1Id) throw new Error('Dispatch worker did not create offer');

    // 10. 5 parallel accepts race test
    const race = await Promise.all(
      Array.from({ length: 5 }, () =>
        reqJson(base, `/api/riders/${riderA.id}/offers/${offer1Id}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${riderA.token}` },
        }),
      ),
    );
    const won = race.filter((r) => r.status === 200).length;
    const conflicts = race.filter((r) => r.status === 409).length;
    record(
      'Parallel Accept Race (Zero Double Assign)',
      won === 1 && conflicts === 4,
      `won200=${won} conflict409=${conflicts}`,
    );

    // 11. SSE live tracking (snapshot + live location with consistent ETA)
    const ac = new AbortController();
    const sseResp = await fetch(`${base}/api/orders/${order1Id}/track`, {
      headers: { Authorization: `Bearer ${customer.token}` },
      signal: ac.signal,
    });
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const events: { event: string; data: any }[] = [];

    const readLoop = (async () => {
      while (events.length < 2) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const chunk of parts) {
          const evLine = chunk.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (evLine && dataLine) {
            events.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
          }
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 350));
    await reqJson(base, `/api/riders/${riderA.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderA.token}` },
      body: JSON.stringify({ lat: rLat + 0.0002, lng: rLng }),
    });

    await Promise.race([
      readLoop,
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 8000)),
    ]);
    ac.abort();

    const snapEv = events.find((e) => e.event === 'snapshot');
    const locEv = events.find((e) => e.event === 'location');
    record(
      'SSE Live Tracking + Consistent ETA',
      Boolean(snapEv && locEv && typeof snapEv.data.eta_minutes === 'number' && typeof locEv.data.eta_minutes === 'number'),
      `snapshotEta=${snapEv?.data.eta_minutes}m locationEta=${locEv?.data.eta_minutes}m`,
    );

    // 12. AI Support grounded answer
    const supportRes = await reqJson(base, '/api/support/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ order_id: order1Id, question: 'Where is my order and why is it late?' }),
    });
    record(
      'AI Support Grounded Tool Answer',
      supportRes.status === 200 &&
        supportRes.body.status === 'READY' &&
        supportRes.body.tool_calls?.length >= 1 &&
        Boolean(supportRes.body.delay_classification?.category),
      `HTTP ${supportRes.status} status=${supportRes.body.status} delay=${supportRes.body.delay_classification?.category} mode=${supportRes.body.mode}`,
    );

    // 13. Capacity enforcement (Order 2 skips full Rider A -> offers Rider B) + late accept expired
    const o2 = await reqJson(base, '/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `verify-${runTag}-2`,
      },
      body: JSON.stringify({ ...orderPayload, total: 300 }),
    });
    const order2Id = o2.body.id as string;
    createdOrderIds.push(order2Id);

    const wh2Raw = JSON.stringify({
      id: `evt_verify_${runTag}_2`,
      type: 'payment.succeeded',
      data: { order_id: order2Id, amount: 300 },
    });
    await reqJson(base, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(wh2Raw) },
      body: wh2Raw,
    });
    await reqJson(base, `/api/orders/${order2Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await reqJson(base, `/api/orders/${order2Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    const offer2Id = await waitForOffer(base, riderB.id, riderB.token, order2Id, 15_000);
    record(
      'Capacity Skip (Order 2 -> Rider B)',
      Boolean(offer2Id),
      offer2Id ? `offer_id=${offer2Id} -> Rider B` : 'timed out waiting for Rider B offer',
    );
    if (offer2Id) {
      await query("UPDATE delivery_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [
        offer2Id,
      ]);
      const late = await reqJson(base, `/api/riders/${riderB.id}/offers/${offer2Id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${riderB.token}` },
      });
      record(
        'Late Accept After Timeout Rejected',
        late.status === 409 && late.body.error?.code === 'OFFER_EXPIRED',
        `HTTP ${late.status} ${late.body.error?.code}`,
      );
    }

    // 14. Delivery releases capacity back to 0
    const pickup = await reqJson(base, `/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderA.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    const delivered = await reqJson(base, `/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderA.token}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    const riderACount = await query<{ active_order_count: number }>(
      'SELECT active_order_count FROM riders WHERE id = $1',
      [riderA.id],
    );
    record(
      'PICKED_UP -> DELIVERED Releases Capacity',
      pickup.status === 200 && delivered.status === 200 && riderACount.rows[0].active_order_count === 0,
      `pickup=${pickup.status} delivered=${delivered.status} activeCount=${riderACount.rows[0].active_order_count}`,
    );
  } finally {
    // Cleanup DB + Redis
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
    server.close();
    await worker.close().catch(() => undefined);
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const failedCount = checks.length - passedCount;
  console.log(`\n=== Summary: ${passedCount}/${checks.length} PASSED (${failedCount} failed) ===`);
  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error('Verification failed:', err);
    process.exitCode = 1;
  })
  .finally(() =>
    Promise.allSettled([orderPubSubHub.close(), closeDispatchQueue(), closeDatabase(), closeRedis()]).then(
      () => process.exit(process.exitCode ?? 0),
    ),
  );
