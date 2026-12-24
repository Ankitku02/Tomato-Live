import { createApp } from './app';
import { closeDatabase } from './config/db';
import { env } from './config/env';
import { closeRedis } from './config/redis';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue';
import { orderPubSubHub } from './modules/tracking/pubsub';
import { startDispatchWorker } from './workers/dispatch.worker';

const app = createApp();
const embeddedWorker = env.RUN_WORKER_IN_API ? startDispatchWorker() : null;
if (embeddedWorker) {
  console.log('Embedded BullMQ dispatch worker started (RUN_WORKER_IN_API=true)');
}

const server = app.listen(env.PORT, () => {
  console.log(`Tomato Live API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down API server...`);

  server.close(async () => {
    await Promise.allSettled([
      embeddedWorker ? embeddedWorker.close() : Promise.resolve(),
      orderPubSubHub.close(),
      closeDispatchQueue(),
      closeDatabase(),
      closeRedis(),
    ]);
    process.exit(0);
  });

  setTimeout(() => {
    console.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
