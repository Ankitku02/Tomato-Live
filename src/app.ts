import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import { checkDatabaseHealth } from './config/db';
import { checkRedisHealth } from './config/redis';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { supportRouter } from './modules/support/support.routes';
import { trackingRouter } from './modules/tracking/tracking.routes';

export function createApp(): Express {
  const app = express();

  app.use(helmet());
  app.use(cors());

  // Mount payment webhook BEFORE express.json() so HMAC verifies exact raw body bytes.
  app.use('/api/payments', paymentsRouter);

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
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);

  // OpenAPI /docs will be registered in Step 10.

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
