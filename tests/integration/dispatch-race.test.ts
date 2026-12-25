import crypto from 'crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { closeDatabase, query } from '../../src/config/db';
import { env } from '../../src/config/env';
import { closeRedis, redis } from '../../src/config/redis';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue';
import { dispatchOrder } from '../../src/modules/dispatch/dispatch.service';

const runIntegration = process.env.RUN_INTEGRATION_TESTS === 'true';

function signWebhook(raw: string, ts = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${ts}.${raw}`, 'utf8')
    .digest('hex');
  return `t=${ts},v1=${v1}`;
}

describe.skipIf(!runIntegration)('Dispatch concurrency integration tests', () => {
  const app = createApp();
  const orderIds: string[] = [];
  const riderIds: string[] = [];

  afterAll(async () => {
    if (orderIds.length > 0) {
      await query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]).catch(() => undefined);
    }
    await query("DELETE FROM users WHERE email LIKE 'eval-%@tomato.local'").catch(() => undefined);
    if (riderIds.length > 0 && redis.status === 'ready') {
      await redis.zrem('riders:geo', ...riderIds).catch(() => undefined);
      await redis
        .del(
          ...riderIds.flatMap((id) => [
            `rider:alive:${id}`,
            `rider:loc:${id}`,
            `rider:active_orders:${id}`,
          ]),
        )
        .catch(() => undefined);
    }
    await Promise.allSettled([closeDispatchQueue(), closeDatabase(), closeRedis()]);
  });

  it(
    'prevents double assignment under 20 concurrent accepts and enforces capacity',
    async () => {
      const actors = await request(app)
        .post('/api/eval/actors')
        .send({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 1,
        });
      expect(actors.status).toBe(201);

      const [riderA, riderB] = actors.body.riders;
      const restaurant = actors.body.restaurants[0];
      const customer = actors.body.customers[0];
      riderIds.push(riderA.id, riderB.id);

      const restCoords = await query<{ lat: number; lng: number }>(
        'SELECT lat, lng FROM restaurants WHERE id = $1',
        [restaurant.id],
      );
      const { lat, lng } = restCoords.rows[0];

      await request(app)
        .post(`/api/riders/${riderA.id}/location`)
        .set('Authorization', `Bearer ${riderA.token}`)
        .send({ lat: lat + 0.0005, lng });
      await request(app)
        .post(`/api/riders/${riderB.id}/location`)
        .set('Authorization', `Bearer ${riderB.token}`)
        .send({ lat: lat + 0.005, lng });

      const createReady = async (total: number) => {
        const o = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', `int-${crypto.randomUUID()}`)
          .send({ restaurant_id: restaurant.id, items: [{ name: 'Item', qty: 1, price: total }], total });
        const orderId = o.body.id as string;
        orderIds.push(orderId);

        const raw = JSON.stringify({
          id: `int_evt_${crypto.randomUUID()}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: total },
        });
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhook(raw))
          .send(raw);
        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' });
        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'READY' });
        return orderId;
      };

      const order1Id = await createReady(250);
      const d1 = await dispatchOrder(order1Id);
      expect(d1.action).toBe('offered');
      expect(d1.riderId).toBe(riderA.id);

      const race = await Promise.all(
        Array.from({ length: 20 }, () =>
          request(app)
            .post(`/api/riders/${riderA.id}/offers/${d1.offerId}/accept`)
            .set('Authorization', `Bearer ${riderA.token}`),
        ),
      );
      expect(race.filter((r) => r.status === 200)).toHaveLength(1);
      expect(race.filter((r) => r.status === 409)).toHaveLength(19);

      const order2Id = await createReady(300);
      const d2 = await dispatchOrder(order2Id);
      expect(d2.action).toBe('offered');
      expect(d2.riderId).toBe(riderB.id);

      // Simulate offer timeout -> late accept must fail cleanly.
      await query("UPDATE delivery_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [
        d2.offerId,
      ]);
      const late = await request(app)
        .post(`/api/riders/${riderB.id}/offers/${d2.offerId}/accept`)
        .set('Authorization', `Bearer ${riderB.token}`);
      expect(late.status).toBe(409);
      expect(late.body.error?.code).toBe('OFFER_EXPIRED');
    },
    30_000,
  );
});
