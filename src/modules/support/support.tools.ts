import { query } from '../../config/db';
import { OrderRow } from '../orders/orders.service';
import { getRiderLocation, isRiderOnline } from '../riders/riders.geo';
import { estimateEtaMinutes, haversineKm } from '../tracking/eta';

export type DelayCategory =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_EN_ROUTE_DELAY'
  | 'DELIVERED'
  | 'CANCELLED';

export interface DelayClassification {
  category: DelayCategory;
  is_delayed: boolean;
  summary: string;
  evidence: {
    status: string;
    payment_status: string;
    elapsed_minutes: number;
    since_accepted_minutes: number | null;
    since_ready_minutes: number | null;
    since_assigned_minutes: number | null;
    since_pickup_minutes: number | null;
    offer_attempts: number;
    expired_offers: number;
    rider_online: boolean | null;
    eta_minutes: number | null;
  };
}

function minutesSince(date: Date | null, nowMs: number): number | null {
  if (!date) return null;
  return Number(((nowMs - date.getTime()) / 60_000).toFixed(1));
}

export async function toolGetOrderStatus(orderId: string) {
  const result = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = result.rows[0];
  if (!order) return null;

  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: Number(order.total),
    rider_id: order.rider_id,
    delay_reason: order.delay_reason,
    cancelled_reason: order.cancelled_reason,
    placed_at: order.placed_at.toISOString(),
    accepted_at: order.accepted_at?.toISOString() ?? null,
    ready_at: order.ready_at?.toISOString() ?? null,
    assigned_at: order.assigned_at?.toISOString() ?? null,
    picked_up_at: order.picked_up_at?.toISOString() ?? null,
    delivered_at: order.delivered_at?.toISOString() ?? null,
    cancelled_at: order.cancelled_at?.toISOString() ?? null,
  };
}

export async function toolGetOrderTimeline(orderId: string) {
  const result = await query<{
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_role: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT event_type, from_status, to_status, actor_role, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC
     LIMIT 50`,
    [orderId],
  );

  return result.rows.map((r) => ({
    event_type: r.event_type,
    from_status: r.from_status,
    to_status: r.to_status,
    actor_role: r.actor_role,
    metadata: r.metadata,
    created_at: r.created_at.toISOString(),
  }));
}

export async function toolGetRiderLocationAndEta(orderId: string) {
  const orderResult = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = orderResult.rows[0];
  if (!order) return null;

  if (!order.rider_id) {
    const tripKm = haversineKm(
      { lat: order.pickup_lat, lng: order.pickup_lng },
      { lat: order.drop_lat, lng: order.drop_lng },
    );
    return {
      rider_assigned: false,
      rider_online: false,
      location: null,
      distance_km: tripKm,
      eta_minutes: order.status === 'CANCELLED' ? 0 : estimateEtaMinutes(tripKm) + 10,
      note: 'No rider is currently assigned to this order.',
    };
  }

  const [loc, online] = await Promise.all([
    getRiderLocation(order.rider_id),
    isRiderOnline(order.rider_id),
  ]);

  if (!loc) {
    return {
      rider_assigned: true,
      rider_id: order.rider_id,
      rider_online: online,
      location: null,
      distance_km: null,
      eta_minutes: null,
      note: online
        ? 'Rider is online but no recent GPS coordinate is cached.'
        : 'Rider has not sent a GPS ping in the last 60 seconds (offline).',
    };
  }

  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const distanceKm =
    order.status === 'DELIVERED' || order.status === 'CANCELLED'
      ? 0
      : order.status === 'PICKED_UP'
        ? haversineKm(loc, drop)
        : Number((haversineKm(loc, pickup) + haversineKm(pickup, drop)).toFixed(3));

  return {
    rider_assigned: true,
    rider_id: order.rider_id,
    rider_online: online,
    location: loc,
    distance_km: distanceKm,
    eta_minutes: estimateEtaMinutes(distanceKm),
    target: order.status === 'PICKED_UP' ? 'customer_drop' : 'restaurant_pickup_then_drop',
  };
}

export function classifyDelayFromEvidence(params: {
  order: Pick<
    OrderRow,
    | 'status'
    | 'payment_status'
    | 'rider_id'
    | 'delay_reason'
    | 'placed_at'
    | 'accepted_at'
    | 'ready_at'
    | 'assigned_at'
    | 'picked_up_at'
  >;
  offerAttempts: number;
  expiredOffers: number;
  riderOnline: boolean | null;
  etaMinutes: number | null;
  nowMs?: number;
}): DelayClassification {
  const { order, offerAttempts, expiredOffers, riderOnline, etaMinutes } = params;
  const nowMs = params.nowMs ?? Date.now();

  const elapsed = minutesSince(order.placed_at, nowMs) ?? 0;
  const sinceAccepted = minutesSince(order.accepted_at, nowMs);
  const sinceReady = minutesSince(order.ready_at, nowMs);
  const sinceAssigned = minutesSince(order.assigned_at, nowMs);
  const sincePickup = minutesSince(order.picked_up_at, nowMs);

  const evidence = {
    status: order.status,
    payment_status: order.payment_status,
    elapsed_minutes: elapsed,
    since_accepted_minutes: sinceAccepted,
    since_ready_minutes: sinceReady,
    since_assigned_minutes: sinceAssigned,
    since_pickup_minutes: sincePickup,
    offer_attempts: offerAttempts,
    expired_offers: expiredOffers,
    rider_online: riderOnline,
    eta_minutes: etaMinutes,
  };

  if (order.status === 'DELIVERED') {
    return { category: 'DELIVERED', is_delayed: false, summary: 'Order has been delivered.', evidence };
  }

  if (order.status === 'CANCELLED') {
    return { category: 'CANCELLED', is_delayed: false, summary: 'Order was cancelled.', evidence };
  }

  if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
    const delayed = elapsed >= 2;
    return {
      category: 'PAYMENT_PENDING',
      is_delayed: delayed,
      summary: delayed
        ? `Payment has been pending for ${elapsed} min, so the restaurant cannot accept the order yet.`
        : 'Order is awaiting payment confirmation before restaurant acceptance.',
      evidence,
    };
  }

  if (order.status === 'PLACED' && order.payment_status === 'SUCCEEDED') {
    const delayed = elapsed >= 5;
    return {
      category: delayed ? 'RESTAURANT_PREP_DELAY' : 'ON_TIME',
      is_delayed: delayed,
      summary: delayed
        ? `Payment succeeded, but the restaurant has not accepted the order after ${elapsed} min.`
        : 'Payment succeeded and the order is waiting for restaurant acceptance.',
      evidence,
    };
  }

  if (order.status === 'ACCEPTED') {
    const wait = sinceAccepted ?? elapsed;
    const delayed = wait >= 15;
    return {
      category: delayed ? 'RESTAURANT_PREP_DELAY' : 'ON_TIME',
      is_delayed: delayed,
      summary: delayed
        ? `Order has been in restaurant preparation for ${wait} min (exceeds 15 min SLA).`
        : `Order is currently being prepared by the restaurant (${wait} min elapsed).`,
      evidence,
    };
  }

  if (order.status === 'READY' && !order.rider_id) {
    const wait = sinceReady ?? 0;
    const noRiderFlagged = order.delay_reason === 'NO_RIDER_AVAILABLE';
    const delayed = noRiderFlagged || wait >= 3 || expiredOffers > 0;
    return {
      category: delayed ? 'NO_RIDER_AVAILABLE' : 'ON_TIME',
      is_delayed: delayed,
      summary: delayed
        ? `Order is READY and waiting for a rider (${wait} min; ${offerAttempts} offer(s) sent, ${expiredOffers} expired).`
        : `Order is READY and dispatch is actively offering it to nearby riders (${offerAttempts} offer(s) sent).`,
      evidence,
    };
  }

  if (order.rider_id && (order.status === 'READY' || order.status === 'PICKED_UP')) {
    const legWait = order.status === 'PICKED_UP' ? (sincePickup ?? 0) : (sinceAssigned ?? 0);
    const offline = riderOnline === false;
    const delayed = offline || legWait >= 15;
    return {
      category: delayed ? 'RIDER_EN_ROUTE_DELAY' : 'ON_TIME',
      is_delayed: delayed,
      summary: offline
        ? 'The assigned rider is currently offline (no GPS ping in the last 60 seconds).'
        : delayed
          ? `Rider leg has taken ${legWait} min (exceeds 15 min threshold).`
          : `Rider is active and en route${etaMinutes !== null ? ` (ETA ~${etaMinutes} min)` : ''}.`,
      evidence,
    };
  }

  return { category: 'ON_TIME', is_delayed: false, summary: 'Order is progressing normally.', evidence };
}

export async function toolClassifyDelayReason(orderId: string): Promise<DelayClassification | null> {
  const orderResult = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = orderResult.rows[0];
  if (!order) return null;

  const offersResult = await query<{ total: string; expired: string }>(
    `SELECT COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE status = 'EXPIRED')::text AS expired
     FROM delivery_offers
     WHERE order_id = $1`,
    [orderId],
  );
  const offerAttempts = Number(offersResult.rows[0]?.total ?? 0);
  const expiredOffers = Number(offersResult.rows[0]?.expired ?? 0);

  const locInfo = await toolGetRiderLocationAndEta(orderId);
  const classification = classifyDelayFromEvidence({
    order,
    offerAttempts,
    expiredOffers,
    riderOnline: order.rider_id ? Boolean(locInfo?.rider_online) : null,
    etaMinutes: locInfo?.eta_minutes ?? null,
  });

  // Persist ops delay classification for active orders so ops dashboards stay fresh.
  if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
    await query(`UPDATE orders SET delay_reason = $2 WHERE id = $1`, [
      orderId,
      classification.category,
    ]).catch(() => undefined);
  }

  return classification;
}
