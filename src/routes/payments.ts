import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';
import { publishOrderEvent } from '../events.js';

export const paymentsRouter = Router();

const TOLERANCE_SEC = 300;

function verifySignature(header: string | undefined, raw: Buffer) {
  if (!header) throw new ApiError(401, 'INVALID_SIGNATURE', 'Missing X-Signature');
  const parts = Object.fromEntries(header.split(',').map(p => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1) throw new ApiError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature');
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_SEC)
    throw new ApiError(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');

  const expected = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET!)
    .update(`${t}.`).update(raw).digest();
  const given = Buffer.from(v1, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected))
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Signature mismatch');
}

const eventSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.coerce.number() }),
});

paymentsRouter.post('/webhook', async (req, res) => {
  const raw: Buffer | undefined = (req as any).rawBody;
  if (!raw) throw new ApiError(400, 'VALIDATION_ERROR', 'Empty body');
  verifySignature(req.header('X-Signature'), raw);

  const ev = eventSchema.parse(req.body);
  if (ev.type !== 'payment.succeeded') return res.json({ status: 'ignored' });

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [ev.data.order_id]);
    const o = rows[0];
    if (!o) throw new ApiError(404, 'NOT_FOUND', 'Order not found');

    // dedupe on provider event id
    const ins = await c.query(
      'INSERT INTO payment_events(id, order_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
      [ev.id, o.id]);
    if (!ins.rows[0]) {
      await c.query('COMMIT');
      return res.json({ status: 'duplicate' });
    }

    // accept the order total in major units or minor units (x100)
    const total = Number(o.total);
    if (ev.data.amount !== total && ev.data.amount !== Math.round(total * 100))
      throw new ApiError(400, 'AMOUNT_MISMATCH', 'Amount does not match order total');

    await c.query(
      `UPDATE orders SET payment_status='PAID',
         status = CASE WHEN status='PLACED' THEN 'ACCEPTED' ELSE status END,
         updated_at = now()
       WHERE id=$1`, [o.id]);

    await c.query('COMMIT');
        publishOrderEvent(o.id, o.status === 'PLACED' ? 'ACCEPTED' : o.status, o.rider_id).catch(console.error);
    res.json({ status: 'processed' });
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
});