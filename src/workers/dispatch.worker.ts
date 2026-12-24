import { Job, Worker } from 'bullmq';
import { createRedisConnection } from '../config/redis';
import { DISPATCH_QUEUE_NAME, DispatchJobData } from '../modules/dispatch/dispatch.queue';
import { dispatchOrder, handleOfferTimeout } from '../modules/dispatch/dispatch.service';

export function startDispatchWorker(): Worker<DispatchJobData> {
  const worker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job: Job<DispatchJobData>) => {
      if (job.data.type === 'dispatch-order') {
        const result = await dispatchOrder(job.data.orderId, job.data.retryCount ?? 0);
        console.log(`[dispatch-worker] dispatch-order ${job.data.orderId}:`, result);
        return result;
      }

      if (job.data.type === 'offer-timeout') {
        const result = await handleOfferTimeout(job.data.offerId, job.data.orderId);
        console.log(`[dispatch-worker] offer-timeout ${job.data.offerId}:`, result);
        return result;
      }

      return null;
    },
    {
      connection: createRedisConnection(true),
      concurrency: 10,
      // Tuned to be friendly with Upstash Redis free-tier command limits.
      stalledInterval: 60_000,
      lockDuration: 30_000,
      maxStalledCount: 2,
    },
  );

  worker.on('failed', (job, err) => {
    console.error(`[dispatch-worker] Job ${job?.id} failed:`, err.message);
  });

  worker.on('error', (err) => {
    console.error('[dispatch-worker] Worker error:', err.message);
  });

  return worker;
}
