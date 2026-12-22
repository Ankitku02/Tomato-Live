import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import { checkDatabaseHealth } from './config/db';
import { checkRedisHealth } from './config/redis';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';

export function createApp(): Express {
  const app = express();

  app.use(helmet());
  app.use(cors());

  // Payment webhook route will be mounted here before express.json() so HMAC verifies raw body.
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req: Request, res: Response) => {
    const [dbOk, redisOk] = await Promise.all([checkDatabaseHealth(), checkRedisHealth()]);
    const healthy = dbOk && redisOk;

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      services: {
        postgres: dbOk ? 'up' : 'down',
        redis: redisOk ? 'up' : 'down',
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/eval', evalRouter);

  // Remaining routes (orders, riders, payments, tracking, support, docs) will be registered here.

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
