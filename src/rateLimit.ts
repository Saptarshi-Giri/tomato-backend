import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { redis } from './redis.js';
import { ApiError } from './errors.js';

const ENABLED = process.env.RATE_LIMIT_ENABLED !== 'false';
const MULT = Number(process.env.RATE_LIMIT_MULTIPLIER ?? 1);

function identity(req: Request, by: 'user' | 'ip') {
  if (by === 'user') {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) {
      try {
        const p = jwt.verify(h.slice(7), process.env.JWT_SECRET!) as jwt.JwtPayload;
        return `u:${p.sub}`;
      } catch { /* fall back to IP */ }
    }
  }
  return `ip:${req.ip}`;
}

export const rateLimit = (o: {
  name: string; limit: number; windowSec: number; by?: 'user' | 'ip'; skip?: (req: Request) => boolean;
}) => async (req: Request, res: Response, next: NextFunction) => {
  if (!ENABLED || o.skip?.(req)) return next();
  const limit = Math.round(o.limit * MULT);
  const key = `rl:${o.name}:${identity(req, o.by ?? 'user')}`;
  try {
    // fixed window: INCR, set expiry only when the key is new (NX), read remaining TTL
    const r = await redis.multi().incr(key).pexpire(key, o.windowSec * 1000, 'NX').pttl(key).exec();
    const count = Number(r![0][1]);
    const ttlMs = Math.max(0, Number(r![2][1]));
    res.set({
      'X-RateLimit-Limit': String(limit),
      'X-RateLimit-Remaining': String(Math.max(0, limit - count)),
      'X-RateLimit-Reset': String(Math.ceil((Date.now() + ttlMs) / 1000)),
    });
    if (count > limit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(ttlMs / 1000))));
      return next(new ApiError(429, 'RATE_LIMITED', 'Too many requests, slow down'));
    }
  } catch (e) {
    console.error('rate limiter unavailable, allowing request', e);   // fail open
  }
  next();
};