import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const queueConnection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });

export const queue = new Queue('dispatch', {
  connection: queueConnection,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});

// one live dispatch job per order (BullMQ ignores a duplicate jobId)
export const enqueueDispatch = (orderId: string) =>
  queue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}` });

export const scheduleExpiry = (offerId: string, delayMs: number) =>
  queue.add('expire', { offerId }, { delay: delayMs, jobId: `expire-${offerId}` });