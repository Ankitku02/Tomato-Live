import { query, withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { redis } from '../../config/redis';
import { AppError } from '../../middleware/errorHandler';
import { publishOrderEvent } from '../orders/orders.service';
import {
  getNearestOnlineRiders,
  trackActiveOrderForRider,
} from '../riders/riders.geo';
import { enqueueOfferTimeout, enqueueOrderDispatch } from './dispatch.queue';

const MAX_NO_RIDER_RETRIES = 6;
const NO_RIDER_RETRY_DELAY_MS = 5_000;

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED';
  attempt_no: number;
  distance_km: number | null;
  expires_at: Date;
  is_valid: boolean;
}

export interface DispatchOutcome {
  action: 'offered' | 'skipped' | 'no_rider_available';
  offerId?: string;
  riderId?: string;
  reason?: string;
}

export async function dispatchOrder(orderId: string, retryCount = 0): Promise<DispatchOutcome> {
  const orderCheck = await query<{
    id: string;
    status: string;
    rider_id: string | null;
    pickup_lat: number;
    pickup_lng: number;
  }>(`SELECT id, status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1`, [orderId]);

  const order = orderCheck.rows[0];
  if (!order) {
    return { action: 'skipped', reason: 'order_not_found' };
  }
  if (order.status !== 'READY') {
    return { action: 'skipped', reason: `order_status_${order.status}` };
  }
  if (order.rider_id) {
    return { action: 'skipped', reason: 'already_assigned' };
  }

  // Expire any stale pending offers for this order before checking active ones.
  await query(
    `UPDATE delivery_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
    [orderId],
  );

  const existingActive = await query<{ id: string }>(
    `SELECT id FROM delivery_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId],
  );
  if (existingActive.rows.length > 0) {
    return { action: 'skipped', reason: 'active_pending_offer_exists' };
  }

  // Skip riders who already received an offer for this order (unless we want to recycle later).
  const previousOffers = await query<{ rider_id: string }>(
    `SELECT rider_id FROM delivery_offers WHERE order_id = $1`,
    [orderId],
  );
  const triedRiderIds = new Set(previousOffers.rows.map((r) => r.rider_id));
  const nextAttemptNo = previousOffers.rows.length + 1;

  // Query nearest ONLINE riders from Redis GEO (filters out riders silent > 60s).
  const nearby = await getNearestOnlineRiders(
    order.pickup_lat,
    order.pickup_lng,
    env.DISPATCH_RADIUS_KM,
    50,
  );
  const untriedNearby = nearby.filter((r) => !triedRiderIds.has(r.riderId));

  if (untriedNearby.length === 0) {
    await markNoRiderAndMaybeRetry(orderId, retryCount);
    return { action: 'no_rider_available', reason: 'no_online_riders_in_radius' };
  }

  // Check spare capacity in PostgreSQL INCLUDING active in-flight pending offers
  // so burst orders fan out across nearby riders instead of piling onto one rider.
  const candidateIds = untriedNearby.map((r) => r.riderId);
  const eligibleResult = await query<{ id: string }>(
    `SELECT r.id
     FROM riders r
     LEFT JOIN (
       SELECT rider_id, COUNT(*)::int AS pending_count
       FROM delivery_offers
       WHERE rider_id = ANY($1::uuid[])
         AND status = 'PENDING'
         AND expires_at > NOW()
       GROUP BY rider_id
     ) p ON p.rider_id = r.id
     WHERE r.id = ANY($1::uuid[])
       AND (r.active_order_count + COALESCE(p.pending_count, 0)) < r.capacity`,
    [candidateIds],
  );
  const eligibleSet = new Set(eligibleResult.rows.map((r) => r.id));
  const chosen = untriedNearby.find((r) => eligibleSet.has(r.riderId));

  if (!chosen) {
    await markNoRiderAndMaybeRetry(orderId, retryCount);
    return { action: 'no_rider_available', reason: 'all_nearby_riders_at_capacity' };
  }

  const createdOffer = await withTransaction(async (client) => {
    // Re-check invariants under row lock so parallel workers can never double-offer.
    const lockedOrder = await client.query<{ id: string; status: string; rider_id: string | null }>(
      `SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const o = lockedOrder.rows[0];
    if (!o || o.status !== 'READY' || o.rider_id !== null) {
      return null;
    }

    const activeOffer = await client.query<{ id: string }>(
      `SELECT id FROM delivery_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
       LIMIT 1`,
      [orderId],
    );
    if (activeOffer.rows.length > 0) {
      return null;
    }

    const lockedRider = await client.query<{
      id: string;
      capacity: number;
      active_order_count: number;
    }>(`SELECT id, capacity, active_order_count FROM riders WHERE id = $1 FOR UPDATE`, [
      chosen.riderId,
    ]);
    const rider = lockedRider.rows[0];
    if (!rider || rider.active_order_count >= rider.capacity) {
      return null;
    }

    const pendingCountRes = await client.query<{ pending_count: number }>(
      `SELECT COUNT(*)::int AS pending_count
       FROM delivery_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
      [chosen.riderId],
    );
    if (rider.active_order_count + (pendingCountRes.rows[0]?.pending_count ?? 0) >= rider.capacity) {
      return null;
    }

    const inserted = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO delivery_offers (order_id, rider_id, status, attempt_no, distance_km, expires_at)
       VALUES ($1, $2, 'PENDING', $3, $4, NOW() + make_interval(secs => $5))
       RETURNING id, expires_at`,
      [orderId, chosen.riderId, nextAttemptNo, chosen.distanceKm, env.OFFER_TIMEOUT_SECONDS],
    );

    const offer = inserted.rows[0];

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'OFFER_CREATED', 'READY', 'READY', NULL, 'system', $2::jsonb)`,
      [
        orderId,
        JSON.stringify({
          offer_id: offer.id,
          rider_id: chosen.riderId,
          distance_km: chosen.distanceKm,
          attempt_no: nextAttemptNo,
          expires_at: offer.expires_at.toISOString(),
        }),
      ],
    );

    return offer;
  });

  if (!createdOffer) {
    // Lost race to another worker or rider filled capacity mid-flight; retry dispatch cleanly.
    await enqueueOrderDispatch(orderId, 500, retryCount + 1);
    return { action: 'skipped', reason: 'lost_dispatch_race' };
  }

  await enqueueOfferTimeout(createdOffer.id, orderId, chosen.riderId, env.OFFER_TIMEOUT_SECONDS);

  await publishOrderEvent(orderId, {
    type: 'offer_created',
    order_id: orderId,
    offer_id: createdOffer.id,
    rider_id: chosen.riderId,
    distance_km: chosen.distanceKm,
    expires_at: createdOffer.expires_at.toISOString(),
    timestamp: new Date().toISOString(),
  });

  // Notify rider channel as well (best effort).
  if (redis.status === 'ready') {
    void redis
      .publish(
        `rider:${chosen.riderId}:offers`,
        JSON.stringify({
          offer_id: createdOffer.id,
          order_id: orderId,
          distance_km: chosen.distanceKm,
          expires_at: createdOffer.expires_at.toISOString(),
        }),
      )
      .catch(() => undefined);
  }

  return {
    action: 'offered',
    offerId: createdOffer.id,
    riderId: chosen.riderId,
  };
}

async function markNoRiderAndMaybeRetry(orderId: string, retryCount: number): Promise<void> {
  await query(
    `UPDATE orders
     SET delay_reason = 'NO_RIDER_AVAILABLE'
     WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
    [orderId],
  );

  if (retryCount < MAX_NO_RIDER_RETRIES) {
    await enqueueOrderDispatch(orderId, NO_RIDER_RETRY_DELAY_MS, retryCount + 1);
  }
}

export async function handleOfferTimeout(
  offerId: string,
  orderId: string,
): Promise<{ expired: boolean; redispatched: boolean }> {
  const expired = await withTransaction(async (client) => {
    const updated = await client.query<{ order_id: string; rider_id: string }>(
      `UPDATE delivery_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING order_id, rider_id`,
      [offerId],
    );
    if (updated.rows.length === 0) {
      return false;
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'OFFER_EXPIRED', 'READY', 'READY', NULL, 'system', $2::jsonb)`,
      [orderId, JSON.stringify({ offer_id: offerId, rider_id: updated.rows[0].rider_id })],
    );
    return true;
  });

  if (!expired) {
    return { expired: false, redispatched: false };
  }

  const orderCheck = await query<{ status: string; rider_id: string | null }>(
    `SELECT status, rider_id FROM orders WHERE id = $1`,
    [orderId],
  );
  const order = orderCheck.rows[0];
  if (order && order.status === 'READY' && !order.rider_id) {
    await enqueueOrderDispatch(orderId, 0, 0);
    return { expired: true, redispatched: true };
  }

  return { expired: true, redispatched: false };
}

export async function getActiveOffersForRider(
  riderId: string,
): Promise<{ offers: { offer_id: string; order_id: string }[] }> {
  const result = await query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id
     FROM delivery_offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId],
  );
  return { offers: result.rows };
}

type AcceptTxResult =
  | { kind: 'accepted'; offer_id: string; order_id: string; rider_id: string; assigned_at: string }
  | { kind: 'expired'; order_id: string }
  | { kind: 'order_unavailable' }
  | { kind: 'capacity_exceeded' };

export async function acceptOffer(
  riderId: string,
  offerId: string,
): Promise<{ offer_id: string; order_id: string; rider_id: string; status: 'ACCEPTED'; assigned_at: string }> {
  // Consistent lock ordering: delivery_offers -> orders -> riders (prevents deadlocks under parallel load).
  const txResult = await withTransaction<AcceptTxResult>(async (client) => {
    const offerResult = await client.query<OfferRow>(
      `SELECT id, order_id, rider_id, status, attempt_no, distance_km, expires_at,
              (expires_at > NOW()) AS is_valid
       FROM delivery_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId],
    );
    const offer = offerResult.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Delivery offer not found');
    }
    if (offer.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to the specified rider');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
    }

    if (!offer.is_valid) {
      await client.query(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId],
      );
      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, 'OFFER_EXPIRED', 'READY', 'READY', NULL, 'system', $2::jsonb)`,
        [offer.order_id, JSON.stringify({ offer_id: offerId, rider_id: riderId, reason: 'late_accept' })],
      );
      return { kind: 'expired', order_id: offer.order_id };
    }

    const orderResult = await client.query<{ id: string; status: string; rider_id: string | null }>(
      `SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [offer.order_id],
    );
    const order = orderResult.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      await client.query(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId],
      );
      return { kind: 'order_unavailable' };
    }

    const riderResult = await client.query<{
      id: string;
      capacity: number;
      active_order_count: number;
    }>(`SELECT id, capacity, active_order_count FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
    const rider = riderResult.rows[0];
    if (!rider || rider.active_order_count >= rider.capacity) {
      return { kind: 'capacity_exceeded' };
    }

    await client.query(
      `UPDATE delivery_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId],
    );

    // Expire any other pending offers for this same order atomically.
    await client.query(
      `UPDATE delivery_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [offer.order_id, offerId],
    );

    const updatedOrder = await client.query<{ assigned_at: Date }>(
      `UPDATE orders
       SET rider_id = $1,
           assigned_at = NOW(),
           delay_reason = CASE WHEN delay_reason = 'NO_RIDER_AVAILABLE' THEN 'ON_TIME' ELSE delay_reason END,
           version = version + 1
       WHERE id = $2 AND rider_id IS NULL
       RETURNING assigned_at`,
      [riderId, offer.order_id],
    );
    if (updatedOrder.rows.length === 0) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
    }

    const updatedRider = await client.query(
      `UPDATE riders
       SET active_order_count = active_order_count + 1
       WHERE id = $1 AND active_order_count < capacity`,
      [riderId],
    );
    if (updatedRider.rowCount === 0) {
      throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider is already at full capacity');
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'OFFER_ACCEPTED', 'READY', 'READY', NULL, 'rider', $2::jsonb)`,
      [offer.order_id, JSON.stringify({ offer_id: offerId, rider_id: riderId })],
    );

    return {
      kind: 'accepted',
      offer_id: offerId,
      order_id: offer.order_id,
      rider_id: riderId,
      assigned_at: updatedOrder.rows[0].assigned_at.toISOString(),
    };
  });

  if (txResult.kind === 'expired') {
    await enqueueOrderDispatch(txResult.order_id, 0, 0).catch(() => undefined);
    throw new AppError(409, 'OFFER_EXPIRED', 'Offer timed out before acceptance');
  }
  if (txResult.kind === 'order_unavailable') {
    throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment');
  }
  if (txResult.kind === 'capacity_exceeded') {
    throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider is already at full capacity');
  }

  // Register active order for rider so 5s location pings stream live to this order.
  await trackActiveOrderForRider(riderId, txResult.order_id);

  await publishOrderEvent(txResult.order_id, {
    type: 'assigned',
    order_id: txResult.order_id,
    offer_id: txResult.offer_id,
    rider_id: txResult.rider_id,
    assigned_at: txResult.assigned_at,
    timestamp: new Date().toISOString(),
  });

  return {
    offer_id: txResult.offer_id,
    order_id: txResult.order_id,
    rider_id: txResult.rider_id,
    status: 'ACCEPTED',
    assigned_at: txResult.assigned_at,
  };
}
