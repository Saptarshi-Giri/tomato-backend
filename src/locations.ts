import { redis } from './redis.js';

const GEO = 'riders:geo';     // GEO set: member = riderId
const SEEN = 'riders:seen';   // ZSET: riderId -> last ping (epoch ms)
export const OFFLINE_MS = 60_000;

export async function recordLocation(riderId: string, lat: number, lng: number) {
  const ts = Date.now();
  await redis.multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, ts, riderId)
    .publish(`rider-loc:${riderId}`, JSON.stringify({ lat, lng, ts }))
    .exec();
  return ts;
}

export async function nearestOnlineRiders(lat: number, lng: number, radiusKm: number, limit = 20) {
  const hits = (await redis.geosearch(
    GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', limit * 3, 'WITHDIST',
  )) as [string, string][];
  if (!hits.length) return [];

  const seen = await redis.zmscore(SEEN, ...hits.map(h => h[0]));
  const cutoff = Date.now() - OFFLINE_MS;
  return hits
    .filter((_, i) => seen[i] !== null && Number(seen[i]) >= cutoff)
    .slice(0, limit)
    .map(([id, d]) => ({ id, distKm: Number(d) }));
}

export async function getRiderLocation(riderId: string) {
  const [pos] = await redis.geopos(GEO, riderId);
  const ts = await redis.zscore(SEEN, riderId);
  if (!pos || !ts) return null;
  return { lng: Number(pos[0]), lat: Number(pos[1]), ts: Number(ts) };
}

// remove riders silent for 60 s
export async function sweepOffline() {
  const stale = await redis.zrangebyscore(SEEN, '-inf', Date.now() - OFFLINE_MS);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
  return stale.length;
}

export function startSweeper() {
  setInterval(() => sweepOffline().catch(console.error), 10_000).unref();
}