import crypto from 'crypto';
import { z } from 'zod';
import { withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { publishOrderEvent } from '../orders/orders.service';

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1).max(255),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().min(0),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;

interface ParsedSignatureHeader {
  timestamp: number;
  v1: string;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader {
  if (!header) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = header.split(',').map((p) => p.trim());
  let tRaw: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') tRaw = val;
    if (key === 'v1') v1 = val;
  }

  if (!tRaw || !/^\d+$/.test(tRaw) || !v1 || !/^[a-fA-F0-9]{64}$/.test(v1)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  return { timestamp: Number(tRaw), v1: v1.toLowerCase() };
}

export function verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): void {
  const { timestamp, v1 } = parseSignatureHeader(signatureHeader);

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS) {
    throw new AppError(401, 'WEBHOOK_EXPIRED', 'Webhook timestamp is outside the allowed tolerance window');
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(v1, 'hex');

  if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
}

export async function processPaymentWebhook(payload: PaymentWebhookPayload): Promise<{
  received: true;
  duplicate: boolean;
  order_id: string;
  payment_status: string;
}> {
  const result = await withTransaction(async (client) => {
    const orderResult = await client.query<{
      id: string;
      status: string;
      payment_status: string;
    }>(`SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE`, [
      payload.data.order_id,
    ]);
    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by payment webhook not found');
    }

    const insertEvent = await client.query<{ id: string }>(
      `INSERT INTO payment_events (event_id, event_type, order_id, amount, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [payload.id, payload.type, payload.data.order_id, payload.data.amount, JSON.stringify(payload)],
    );

    if (insertEvent.rows.length === 0) {
      return {
        received: true as const,
        duplicate: true,
        order_id: order.id,
        payment_status: order.payment_status,
      };
    }

    let nextPaymentStatus = order.payment_status;
    if (payload.type === 'payment.succeeded' && order.payment_status !== 'SUCCEEDED') {
      nextPaymentStatus = 'SUCCEEDED';
      await client.query(`UPDATE orders SET payment_status = 'SUCCEEDED', version = version + 1 WHERE id = $1`, [
        order.id,
      ]);
      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'PAYMENT_SUCCEEDED', $2, $2, NULL, 'system', $3::jsonb)`,
        [order.id, order.status, JSON.stringify({ event_id: payload.id, amount: payload.data.amount })],
      );
    } else if (payload.type === 'payment.failed' && order.payment_status === 'PENDING') {
      nextPaymentStatus = 'FAILED';
      await client.query(`UPDATE orders SET payment_status = 'FAILED', version = version + 1 WHERE id = $1`, [
        order.id,
      ]);
      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'PAYMENT_FAILED', $2, $2, NULL, 'system', $3::jsonb)`,
        [order.id, order.status, JSON.stringify({ event_id: payload.id, amount: payload.data.amount })],
      );
    }

    return {
      received: true as const,
      duplicate: false,
      order_id: order.id,
      payment_status: nextPaymentStatus,
    };
  });

  if (!result.duplicate) {
    await publishOrderEvent(result.order_id, {
      type: 'payment',
      order_id: result.order_id,
      payment_status: result.payment_status,
      timestamp: new Date().toISOString(),
    });
  }

  return result;
}
