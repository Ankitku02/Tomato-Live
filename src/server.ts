import { createApp } from './app';
import { closeDatabase } from './config/db';
import { env } from './config/env';
import { closeRedis } from './config/redis';

const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(`Tomato Live API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down API server...`);

  server.close(async () => {
    await Promise.allSettled([closeDatabase(), closeRedis()]);
    process.exit(0);
  });

  setTimeout(() => {
    console.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
