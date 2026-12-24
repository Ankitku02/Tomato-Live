import crypto from 'crypto';
import { query, withTransaction } from '../../config/db';
import { redis } from '../../config/redis';
import { AuthUser } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { enqueueOrderDispatch } from '../dispatch/dispatch.queue';
import { untrackActiveOrderForRider } from '../riders/riders.geo';
import { CreateOrderInput, UpdateOrderStatusInput } from './orders.schemas';
import {
  getAllowedNextStatuses,
  getTransitionRule,
  OrderStatus,
  PaymentStatus,
} from './stateMachine';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string;
  items: unknown[];
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  delay_reason: string | null;
  cancelled_reason: string | null;
  placed_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: unknown[];
  pickup: { lat: number; lng: number };
  drop: { lat: number; lng: number };
  delay_reason: string | null;
  cancelled_reason: string | null;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export function serializeOrder(row: OrderRow): OrderResponse {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: Array.isArray(row.items) ? row.items : [],
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    delay_reason: row.delay_reason,
    cancelled_reason: row.cancelled_reason,
    placed_at: row.placed_at.toISOString(),
    accepted_at: row.accepted_at ? row.accepted_at.toISOString() : null,
    ready_at: row.ready_at ? row.ready_at.toISOString() : null,
    assigned_at: row.assigned_at ? row.assigned_at.toISOString() : null,
    picked_up_at: row.picked_up_at ? row.picked_up_at.toISOString() : null,
    delivered_at: row.delivered_at ? row.delivered_at.toISOString() : null,
    cancelled_at: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    version: row.version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function hashPayload(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function computeOrderTotal(input: CreateOrderInput): number {
  if (typeof input.total === 'number') {
    return Number(input.total.toFixed(2));
  }
  const computed = input.items.reduce((sum, item) => {
    const qty = item.qty ?? item.quantity ?? 1;
    const price = item.price ?? 0;
    return sum + qty * price;
  }, 0);
  return Number(computed.toFixed(2));
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

export async function publishOrderEvent(orderId: string, event: Record<string, unknown>): Promise<void> {
  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    await redis.publish(`order:${orderId}:events`, JSON.stringify(event));
  } catch (err) {
    console.error(`Failed to publish realtime event for order ${orderId}:`, err);
  }
}

export async function createOrder(
  user: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ statusCode: number; body: OrderResponse; replayed: boolean }> {
  const method = 'POST';
  const path = '/api/orders';
  const requestHash = hashPayload(input);

  // Fast check before inserting (also handles idempotent replays cleanly).
  const existing = await query<{
    request_hash: string;
    response_status: number;
    response_body: OrderResponse;
  }>(
    `SELECT request_hash, response_status, response_body
     FROM idempotency_keys
     WHERE idempotency_key = $1 AND user_id = $2 AND method = $3 AND path = $4`,
    [idempotencyKey, user.id, method, path],
  );

  if (existing.rows[0]) {
    if (existing.rows[0].request_hash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload',
      );
    }
    return {
      statusCode: existing.rows[0].response_status,
      body: existing.rows[0].response_body,
      replayed: true,
    };
  }

  try {
    const created = await withTransaction(async (client) => {
      const restResult = await client.query<{ id: string; lat: number; lng: number }>(
        `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
        [input.restaurant_id],
      );
      const restaurant = restResult.rows[0];
      if (!restaurant) {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
      }

      const dropLat = input.drop?.lat ?? input.drop_lat ?? Number((restaurant.lat + 0.01).toFixed(6));
      const dropLng = input.drop?.lng ?? input.drop_lng ?? Number((restaurant.lng + 0.01).toFixed(6));
      const total = computeOrderTotal(input);

      const orderResult = await client.query<OrderRow>(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status,
           total, items, pickup_lat, pickup_lng, drop_lat, drop_lng
         )
         VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7, $8)
         RETURNING *`,
        [
          user.id,
          restaurant.id,
          total,
          JSON.stringify(input.items),
          restaurant.lat,
          restaurant.lng,
          dropLat,
          dropLng,
        ],
      );
      const order = orderResult.rows[0];

      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'ORDER_PLACED', NULL, 'PLACED', $2, $3, $4::jsonb)`,
        [order.id, user.id, user.role, JSON.stringify({ total })],
      );

      const responseBody = serializeOrder(order);

      await client.query(
        `INSERT INTO idempotency_keys (
           idempotency_key, user_id, method, path, request_hash, response_status, response_body
         )
         VALUES ($1, $2, $3, $4, $5, 201, $6::jsonb)`,
        [idempotencyKey, user.id, method, path, requestHash, JSON.stringify(responseBody)],
      );

      return responseBody;
    });

    await publishOrderEvent(created.id, {
      type: 'status',
      order_id: created.id,
      status: created.status,
      payment_status: created.payment_status,
      timestamp: new Date().toISOString(),
    });

    return { statusCode: 201, body: created, replayed: false };
  } catch (err) {
    // Handle concurrent duplicate requests racing past the initial lookup.
    if (isPgUniqueViolation(err)) {
      const winner = await query<{
        request_hash: string;
        response_status: number;
        response_body: OrderResponse;
      }>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE idempotency_key = $1 AND user_id = $2 AND method = $3 AND path = $4`,
        [idempotencyKey, user.id, method, path],
      );
      if (winner.rows[0]) {
        if (winner.rows[0].request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different request payload',
          );
        }
        return {
          statusCode: winner.rows[0].response_status,
          body: winner.rows[0].response_body,
          replayed: true,
        };
      }
    }
    throw err;
  }
}

export function assertOrderReadAccess(user: AuthUser, order: OrderRow): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && user.restaurantId === order.restaurant_id) return;
  if (user.role === 'rider' && user.riderId && order.rider_id === user.riderId) return;

  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

export async function getOrderById(user: AuthUser, orderId: string): Promise<OrderResponse> {
  const result = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = result.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  assertOrderReadAccess(user, order);
  return serializeOrder(order);
}

function assertActorOwnsOrderForTransition(user: AuthUser, order: OrderRow): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && user.restaurantId === order.restaurant_id) return;
  if (user.role === 'rider' && user.riderId && order.rider_id === user.riderId) return;

  throw new AppError(403, 'FORBIDDEN', 'You are not authorized to modify this order');
}

export async function transitionOrderStatus(
  user: AuthUser,
  orderId: string,
  input: UpdateOrderStatusInput,
): Promise<OrderResponse> {
  const updated = await withTransaction(async (client) => {
    const orderResult = await client.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    assertActorOwnsOrderForTransition(user, order);

    const rule = getTransitionRule(order.status, input.status);
    if (!rule) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Illegal transition from ${order.status} to ${input.status}`,
        { allowed_next: getAllowedNextStatuses(order.status) },
      );
    }

    if (!rule.roles.includes(user.role)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Role '${user.role}' cannot transition order from ${order.status} to ${input.status}`,
      );
    }

    if (rule.requiresPaymentSucceeded && order.payment_status !== 'SUCCEEDED') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment has succeeded',
        { payment_status: order.payment_status },
      );
    }

    const timestampColumnMap: Partial<Record<OrderStatus, string>> = {
      ACCEPTED: 'accepted_at',
      READY: 'ready_at',
      PICKED_UP: 'picked_up_at',
      DELIVERED: 'delivered_at',
      CANCELLED: 'cancelled_at',
    };
    const tsCol = timestampColumnMap[input.status];

    const updateResult = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $2,
           ${tsCol ? `${tsCol} = NOW(),` : ''}
           cancelled_reason = CASE WHEN $2 = 'CANCELLED' THEN COALESCE($3, cancelled_reason) ELSE cancelled_reason END,
           delay_reason = CASE WHEN $2 = 'CANCELLED' THEN 'CANCELLED' ELSE delay_reason END,
           version = version + 1
       WHERE id = $1 AND status = $4
       RETURNING *`,
      [orderId, input.status, input.reason ?? null, order.status],
    );

    const updatedOrder = updateResult.rows[0];
    if (!updatedOrder) {
      throw new AppError(409, 'CONFLICT', 'Order state changed concurrently; retry');
    }

    // Release rider capacity atomically on terminal states.
    if ((input.status === 'DELIVERED' || input.status === 'CANCELLED') && order.rider_id) {
      await client.query(
        `UPDATE riders
         SET active_order_count = GREATEST(active_order_count - 1, 0)
         WHERE id = $1`,
        [order.rider_id],
      );
    }

    if (input.status === 'CANCELLED') {
      await client.query(
        `UPDATE delivery_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        orderId,
        input.status === 'CANCELLED' ? 'ORDER_CANCELLED' : 'STATUS_CHANGED',
        order.status,
        input.status,
        user.id,
        user.role,
        JSON.stringify(input.reason ? { reason: input.reason } : {}),
      ],
    );

    return serializeOrder(updatedOrder);
  });

  await publishOrderEvent(updated.id, {
    type: 'status',
    order_id: updated.id,
    status: updated.status,
    payment_status: updated.payment_status,
    rider_id: updated.rider_id,
    timestamp: new Date().toISOString(),
  });

  if ((updated.status === 'DELIVERED' || updated.status === 'CANCELLED') && updated.rider_id) {
    await untrackActiveOrderForRider(updated.rider_id, updated.id);
  }

  if (updated.status === 'READY') {
    await enqueueOrderDispatch(updated.id);
  }

  return updated;
}
