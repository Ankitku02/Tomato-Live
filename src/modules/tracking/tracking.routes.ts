import { NextFunction, Request, Response, Router } from 'express';
import { query } from '../../config/db';
import { AuthUser, verifyAccessToken } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { validate } from '../../middleware/validate';
import { orderIdParamSchema } from '../orders/orders.schemas';
import { assertOrderReadAccess, OrderRow } from '../orders/orders.service';
import { getRiderLocation, isRiderOnline } from '../riders/riders.geo';
import { estimateEtaMinutes, haversineKm, LatLng } from './eta';
import { orderPubSubHub } from './pubsub';

export const trackingRouter = Router();

function authenticateTrackingRequest(req: Request): AuthUser {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    if (token) return verifyAccessToken(token);
  }
  // Optional query token for native browser EventSource clients (cannot send custom headers).
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (queryToken) {
    return verifyAccessToken(queryToken);
  }
  throw new AppError(401, 'UNAUTHORIZED', 'Missing Authorization Bearer token (or ?token= for SSE)');
}

async function buildTrackingSnapshot(order: OrderRow) {
  const pickup: LatLng = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop: LatLng = { lat: order.drop_lat, lng: order.drop_lng };

  let location: { lat: number; lng: number; updated_at: string } | null = null;
  let riderOnline = false;
  let distanceKm: number | null = null;
  let etaMinutes: number | null = null;

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    distanceKm = 0;
    etaMinutes = 0;
  } else if (order.rider_id) {
    const [redisLoc, online] = await Promise.all([
      getRiderLocation(order.rider_id),
      isRiderOnline(order.rider_id),
    ]);
    riderOnline = online;

    if (redisLoc) {
      location = redisLoc;
    } else {
      const dbRider = await query<{
        last_lat: number | null;
        last_lng: number | null;
        last_seen_at: Date | null;
      }>(`SELECT last_lat, last_lng, last_seen_at FROM riders WHERE id = $1`, [order.rider_id]);
      const r = dbRider.rows[0];
      if (r && r.last_lat !== null && r.last_lng !== null) {
        location = {
          lat: r.last_lat,
          lng: r.last_lng,
          updated_at: r.last_seen_at ? r.last_seen_at.toISOString() : order.updated_at.toISOString(),
        };
      }
    }

    if (location) {
      if (order.status === 'PICKED_UP') {
        distanceKm = haversineKm(location, drop);
      } else {
        // Before pickup, rider travels to restaurant then to customer.
        distanceKm = Number((haversineKm(location, pickup) + haversineKm(pickup, drop)).toFixed(3));
      }
      etaMinutes = estimateEtaMinutes(distanceKm);
    }
  } else {
    // No rider assigned yet: provide baseline pickup->drop estimate + prep buffer.
    distanceKm = haversineKm(pickup, drop);
    etaMinutes = estimateEtaMinutes(distanceKm) + (order.status === 'READY' ? 5 : 12);
  }

  return {
    type: 'snapshot',
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    rider_online: riderOnline,
    pickup,
    drop,
    location,
    distance_km: distanceKm,
    eta_minutes: etaMinutes,
    delay_reason: order.delay_reason,
    timestamp: new Date().toISOString(),
  };
}

function writeSseEvent(res: Response, eventName: string, data: unknown): void {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

trackingRouter.get(
  '/:id/track',
  validate({ params: orderIdParamSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = authenticateTrackingRequest(req);
      const orderId = req.params.id;

      const orderResult = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
      const order = orderResult.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      assertOrderReadAccess(user, order);

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const snapshot = await buildTrackingSnapshot(order);
      writeSseEvent(res, 'snapshot', snapshot);

      const unsubscribe = await orderPubSubHub.subscribe(orderId, (rawMessage) => {
        try {
          const parsed = JSON.parse(rawMessage) as { type?: string };
          writeSseEvent(res, parsed.type || 'update', parsed);
        } catch {
          writeSseEvent(res, 'update', { raw: rawMessage });
        }
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': ping\n\n');
        }
      }, 20_000);
      heartbeat.unref();

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        void unsubscribe();
      };

      req.on('close', cleanup);
      res.on('close', cleanup);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      next(err);
    }
  },
);
