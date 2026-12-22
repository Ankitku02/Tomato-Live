import Redis, { RedisOptions } from 'ioredis';
import { env } from './env';

export function buildRedisOptions(overrides: RedisOptions = {}): RedisOptions {
  return {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: true,
    ...overrides,
  };
}

export const redis = new Redis(env.REDIS_URL, buildRedisOptions());

redis.on('error', (err) => {
  console.error('Redis client error:', err.message);
});

export function createRedisConnection(forBullMQ = false): Redis {
  const client = new Redis(
    env.REDIS_URL,
    buildRedisOptions(forBullMQ ? { maxRetriesPerRequest: null } : {}),
  );
  client.on('error', (err) => {
    console.error('Redis connection error:', err.message);
  });
  return client;
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    const pong = await redis.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  if (redis.status !== 'end') {
    await redis.quit().catch(() => redis.disconnect());
  }
}
