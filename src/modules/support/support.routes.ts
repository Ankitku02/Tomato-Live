import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { askSupport, getOpsDelaySummary } from './support.service';

export const supportRouter = Router();

const askSupportSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().trim().min(1).max(500),
});

supportRouter.post(
  '/ask',
  requireAuth,
  validate({ body: askSupportSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { order_id, question } = req.body as { order_id: string; question: string };
      const result = await askSupport(req.user!, order_id, question);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

supportRouter.get(
  '/ops/delays',
  requireAuth,
  requireRole('admin'),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const summary = await getOpsDelaySummary();
      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  },
);
