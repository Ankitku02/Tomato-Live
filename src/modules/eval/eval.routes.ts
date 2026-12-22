import { NextFunction, Request, Response, Router } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { validate } from '../../middleware/validate';
import { createEvalActorsSchema } from './eval.schemas';
import { createEvalActors } from './eval.service';

export const evalRouter = Router();

evalRouter.use((_req: Request, _res: Response, next: NextFunction) => {
  if (!env.ENABLE_EVAL_HOOKS) {
    next(new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled'));
    return;
  }
  next();
});

evalRouter.post(
  '/actors',
  validate({ body: createEvalActorsSchema }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await createEvalActors(req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);
