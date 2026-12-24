import { closeDatabase } from './config/db';
import { env } from './config/env';
import { closeRedis } from './config/redis';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue';
import { startDispatchWorker } from './workers/dispatch.worker';

console.log(`Tomato Live dispatch worker starting (${env.NODE_ENV})...`);
console.log(
  `Config: radius=${env.DISPATCH_RADIUS_KM}km, offerTimeout=${env.OFFER_TIMEOUT_SECONDS}s, offlineAfter=${env.RIDER_OFFLINE_SECONDS}s`,
);

const worker = startDispatchWorker();

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down dispatch worker...`);
  await Promise.allSettled([worker.close(), closeDispatchQueue(), closeDatabase(), closeRedis()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
