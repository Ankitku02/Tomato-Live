import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { checkDatabaseHealth } from './config/db';
import { checkRedisHealth } from './config/redis';
import { openApiSpec } from './docs/openapi';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { redisRateLimiter } from './middleware/rateLimit';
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

  // OpenAPI JSON + Swagger UI (disable CSP on /docs only so Swagger assets execute cleanly).
  app.get('/openapi.json', (_req: Request, res: Response) => {
    res.status(200).json(openApiSpec);
  });
  app.use(
    '/docs',
    helmet({ contentSecurityPolicy: false }),
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, { customSiteTitle: 'Tomato Live API Docs' }),
  );

  // Mount payment webhook BEFORE express.json() so HMAC verifies exact raw body bytes.
  app.use('/api/payments', paymentsRouter);

  app.use(express.json({ limit: '1mb' }));

  // Bonus: Redis-backed rate limiting (scoped per actor or IP; skips /health, /docs, /api/eval, webhooks).
  app.use(redisRateLimiter);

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

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
