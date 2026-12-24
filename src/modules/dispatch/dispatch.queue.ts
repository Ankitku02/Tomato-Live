import { Queue } from 'bullmq';
import { env } from '../../config/env';
import { createRedisConnection } from '../../config/redis';

export const DISPATCH_QUEUE_NAME = 'order-dispatch';

export type DispatchJobData =
  | { type: 'dispatch-order'; orderId: string; retryCount?: number }
  | { type: 'offer-timeout'; offerId: string; orderId: string; riderId: string };

let queueInstance: Queue<DispatchJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!queueInstance) {
    queueInstance = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: createRedisConnection(true),
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
      },
    });
  }
  return queueInstance;
}

export type DispatchJobEnqueuer = (orderId: string, delayMs?: number, retryCount?: number) => Promise<void>;
let customEnqueuer: DispatchJobEnqueuer | null = null;

export function registerDispatchEnqueuer(enqueuer: DispatchJobEnqueuer): void {
  customEnqueuer = enqueuer;
}

export async function enqueueOrderDispatch(
  orderId: string,
  delayMs = 0,
  retryCount = 0,
): Promise<void> {
  if (customEnqueuer) {
    await customEnqueuer(orderId, delayMs, retryCount);
    return;
  }

  const queue = getDispatchQueue();
  const jobId = `dispatch-${orderId}-${retryCount}-${Date.now()}`;
  await queue.add(
    'dispatch-order',
    { type: 'dispatch-order', orderId, retryCount },
    {
      jobId,
      ...(delayMs > 0 ? { delay: delayMs } : {}),
    },
  );
}

export async function enqueueOfferTimeout(
  offerId: string,
  orderId: string,
  riderId: string,
  timeoutSeconds = env.OFFER_TIMEOUT_SECONDS,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    'offer-timeout',
    { type: 'offer-timeout', offerId, orderId, riderId },
    {
      jobId: `timeout-${offerId}`,
      delay: Math.max(1, timeoutSeconds) * 1000,
    },
  );
}

export async function closeDispatchQueue(): Promise<void> {
  if (queueInstance) {
    await queueInstance.close();
    queueInstance = null;
  }
}
