import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { validate } from '../../middleware/validate';
import {
  createOrderSchema,
  orderIdParamSchema,
  updateOrderStatusSchema,
} from './orders.schemas';
import { createOrder, getOrderById, transitionOrderStatus } from './orders.service';

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  requireAuth,
  requireRole('customer', 'admin'),
  validate({ body: createOrderSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key')?.trim();
      if (!idempotencyKey || idempotencyKey.length > 255) {
        throw new AppError(
          400,
          'IDEMPOTENCY_KEY_REQUIRED',
          'A valid Idempotency-Key header (1-255 chars) is required',
        );
      }

      const result = await createOrder(req.user!, idempotencyKey, req.body);
      if (result.replayed) {
        res.setHeader('X-Idempotent-Replay', 'true');
      }
      res.status(result.statusCode).json(result.body);
    } catch (err) {
      next(err);
    }
  },
);

ordersRouter.get(
  '/:id',
  requireAuth,
  validate({ params: orderIdParamSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const order = await getOrderById(req.user!, req.params.id);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  },
);

ordersRouter.post(
  '/:id/status',
  requireAuth,
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const order = await transitionOrderStatus(req.user!, req.params.id, req.body);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  },
);
