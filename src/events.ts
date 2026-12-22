import { redis } from './redis.js';

export const publishOrderEvent = (orderId: string, status: string, riderId: string | null) =>
  redis.publish(`order-evt:${orderId}`, JSON.stringify({ status, rider_id: riderId }));