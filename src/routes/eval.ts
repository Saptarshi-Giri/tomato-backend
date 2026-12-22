import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';
import { signToken } from '../auth.js';

export const evalRouter = Router();

const schema = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(1000).default(0),
  customers: z.number().int().min(0).max(5000).default(0),
  near: z.object({ lat: z.number(), lng: z.number() }),
  rider_capacity: z.number().int().min(1).default(2),
});

const jitter = () => (Math.random() - 0.5) * 0.04; // ~±2 km

evalRouter.post('/actors', async (req, res) => {
  if (process.env.ENABLE_EVAL_HOOKS !== 'true')
    throw new ApiError(404, 'NOT_FOUND', 'Not found');
  const b = schema.parse(req.body);
  const out = { riders: [] as any[], restaurants: [] as any[], customers: [] as any[] };

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const mk = async (role: string) =>
      (await c.query(`INSERT INTO users(role,name) VALUES($1,$2) RETURNING id`, [role, `eval-${role}`])).rows[0].id as string;

    for (let i = 0; i < b.riders; i++) {
      const id = await mk('rider');
      await c.query('INSERT INTO riders(id,capacity) VALUES($1,$2)', [id, b.rider_capacity]);
      out.riders.push({ id, token: signToken({ id, role: 'rider' }), capacity: b.rider_capacity });
    }
    for (let i = 0; i < b.restaurants; i++) {
      const id = await mk('restaurant');
      await c.query('INSERT INTO restaurants(id,lat,lng) VALUES($1,$2,$3)',
        [id, b.near.lat + jitter(), b.near.lng + jitter()]);
      out.restaurants.push({ id, token: signToken({ id, role: 'restaurant' }) });
    }
    for (let i = 0; i < b.customers; i++) {
      const id = await mk('customer');
      out.customers.push({ id, token: signToken({ id, role: 'customer' }) });
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  res.status(201).json(out);
});