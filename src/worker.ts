import { closeDatabase } from './config/db';
import { env } from './config/env';
import { closeRedis } from './config/redis';

console.log(`Tomato Live dispatch worker initialized (${env.NODE_ENV})`);
console.log(
  `Config: radius=${env.DISPATCH_RADIUS_KM}km, offerTimeout=${env.OFFER_TIMEOUT_SECONDS}s, offlineAfter=${env.RIDER_OFFLINE_SECONDS}s`,
);

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down dispatch worker...`);
  await Promise.allSettled([closeDatabase(), closeRedis()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

// Keep process alive until BullMQ workers are attached in Step 7.
setInterval(() => {
  // idle heartbeat placeholder
}, 60_000);
