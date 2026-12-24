import { NextFunction, Request, Response, Router } from 'express';
import { query } from '../../config/db';
import { AuthUser, requireAuth, requireRole } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { validate } from '../../middleware/validate';
import { acceptOffer, getActiveOffersForRider } from '../dispatch/dispatch.service';
import { LatLng } from '../tracking/eta';
import {
  publishLocationToActiveOrders,
  recordRiderLocationPing,
} from './riders.geo';
import {
  acceptOfferParamSchema,
  riderIdParamSchema,
  riderLocationBodySchema,
} from './riders.schemas';

export const ridersRouter = Router();

function assertRiderOwnership(user: AuthUser, riderId: string): void {
  if (user.role === 'admin') return;
  if (user.role === 'rider' && user.riderId === riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You are not authorized to act as this rider');
}

ridersRouter.post(
  '/:id/location',
  requireAuth,
  requireRole('rider', 'admin'),
  validate({ params: riderIdParamSchema, body: riderLocationBodySchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const riderId = req.params.id;
      assertRiderOwnership(req.user!, riderId);

      const { lat, lng } = req.body as LatLng;
      const { activeOrderIds, updatedAt } = await recordRiderLocationPing(riderId, lat, lng);

      // Stream location + ETA to active orders without touching Postgres when rider is idle.
      if (activeOrderIds.length > 0) {
        const destResult = await query<{
          id: string;
          status: string;
          pickup_lat: number;
          pickup_lng: number;
          drop_lat: number;
          drop_lng: number;
        }>(
          `SELECT id, status, pickup_lat, pickup_lng, drop_lat, drop_lng
           FROM orders
           WHERE id = ANY($1::uuid[])`,
          [activeOrderIds],
        );

        const destMap = new Map<string, LatLng>();
        for (const row of destResult.rows) {
          // Before pickup, ETA targets restaurant pickup; after pickup, ETA targets customer drop.
          destMap.set(
            row.id,
            row.status === 'PICKED_UP'
              ? { lat: row.drop_lat, lng: row.drop_lng }
              : { lat: row.pickup_lat, lng: row.pickup_lng },
          );
        }

        await publishLocationToActiveOrders(riderId, activeOrderIds, { lat, lng }, updatedAt, destMap);
      }

      res.status(200).json({
        rider_id: riderId,
        lat,
        lng,
        online: true,
        updated_at: updatedAt,
      });
    } catch (err) {
      next(err);
    }
  },
);

// Exact test hook contract: returns {"offers": [{"offer_id", "order_id"}]}
ridersRouter.get(
  '/:id/offers',
  requireAuth,
  requireRole('rider', 'admin'),
  validate({ params: riderIdParamSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const riderId = req.params.id;
      assertRiderOwnership(req.user!, riderId);

      const offers = await getActiveOffersForRider(riderId);
      res.status(200).json(offers);
    } catch (err) {
      next(err);
    }
  },
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  requireRole('rider', 'admin'),
  validate({ params: acceptOfferParamSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id: riderId, offerId } = req.params;
      assertRiderOwnership(req.user!, riderId);

      const result = await acceptOffer(riderId, offerId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);
