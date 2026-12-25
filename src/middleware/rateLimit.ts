import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { verifyAccessToken } from './auth';
import { redis } from '../config/redis';
import { AppError } from './errorHandler';

function getRateLimitIdentity(req: Request): string {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const user = verifyAccessToken(authHeader.slice('Bearer '.length).trim());
      return `actor:${user.riderId ?? user.restaurantId ?? user.id}`;
    } catch {
      // Fall back to IP if token is invalid/expired.
    }
  }
  const forwarded = req.headers['x-forwarded-for'];
  const ip = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : req.ip || 'unknown';
  return `ip:${ip}`;
}

function shouldSkipRateLimit(req: Request): boolean {
  const path = req.path;
  return (
    path === '/health' ||
    path === '/openapi.json' ||
    path.startsWith('/docs') ||
    path.startsWith('/api/payments/webhook') ||
    path.startsWith('/api/eval/')
  );
}

export function redisRateLimiter(req: Request, res: Response, next: NextFunction): void {
  if (!env.RATE_LIMIT_ENABLED || shouldSkipRateLimit(req)) {
    next();
    return;
  }

  const windowSec = env.RATE_LIMIT_WINDOW_SECONDS;
  const maxRequests = env.RATE_LIMIT_MAX_REQUESTS;
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const key = `ratelimit:${getRateLimitIdentity(req)}:${bucket}`;
  const resetAt = (bucket + 1) * windowSec;

  const run = async () => {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    const pipeline = redis.pipeline();
    pipeline.incr(key);
    pipeline.expire(key, windowSec + 5);
    const results = await pipeline.exec();
    const count = Number(results?.[0]?.[1] ?? 1);
    const remaining = Math.max(0, maxRequests - count);

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetAt));

    if (count > maxRequests) {
      res.setHeader('Retry-After', String(Math.max(1, resetAt - Math.floor(Date.now() / 1000))));
      next(
        new AppError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `Rate limit exceeded (${maxRequests} requests per ${windowSec}s window)`,
        ),
      );
      return;
    }

    next();
  };

  // Fail-open so a transient Redis hiccup never blocks core traffic.
  run().catch(() => next());
}
