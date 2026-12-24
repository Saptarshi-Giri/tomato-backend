import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';
import { requireAuth, requireRole } from '../auth.js';
import { formatOrder, canView, transition } from '../orders.js';
import { openTrack } from '../tracking.js';
import { rateLimit } from '../rateLimit.js';

export const ordersRouter = Router();
ordersRouter.use(requireAuth);

const createSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    name: z.string().min(1),
    price: z.number().positive(),
    qty: z.number().int().positive(),
  })).min(1),
  dest: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
});

ordersRouter.post('/', rateLimit({ name: 'order-create', limit: 300, windowSec: 60 }), requireRole('customer'), async (req, res) => {
  const key = req.header('Idempotency-Key');
  if (!key) throw new ApiError(400, 'VALIDATION_ERROR', 'Idempotency-Key header is required');
  const b = createSchema.parse(req.body);
  const total = b.items.reduce((s, i) => s + i.price * i.qty, 0);

  try {
    const ins = await pool.query(
      `INSERT INTO orders(customer_id,restaurant_id,items,total,dest_lat,dest_lng,idempotency_key)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [req.user!.id, b.restaurant_id, JSON.stringify(b.items), total, b.dest.lat, b.dest.lng, key]);
    if (ins.rows[0]) return res.status(201).json(formatOrder(ins.rows[0]));

    const ex = await pool.query(
      'SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [req.user!.id, key]);
    res.status(200).json(formatOrder(ex.rows[0]));
  } catch (e: any) {
    if (e.code === '23503') throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found');
    throw e;
  }
});

ordersRouter.get('/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const r = await pool.query('SELECT * FROM orders WHERE id=$1', [id]);
  const o = r.rows[0];
  if (!o || !canView(o, req.user!)) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  res.json(formatOrder(o));
});

ordersRouter.post('/:id/status', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { status } = z.object({
    status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  }).parse(req.body);
  res.json(await transition(id, req.user!, status));
});

ordersRouter.get('/:id/track', async (req, res) => {
  await openTrack(req, res, z.string().uuid().parse(req.params.id));
});