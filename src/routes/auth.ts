import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';
import { signToken } from '../auth.js';
import { rateLimit } from '../rateLimit.js';

export const authRouter = Router();
authRouter.use(rateLimit({ name: 'auth', limit: 20, windowSec: 60, by: 'ip' }));

const registerSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

authRouter.post('/register', async (req, res) => {
  const b = registerSchema.parse(req.body);
  if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined))
    throw new ApiError(400, 'VALIDATION_ERROR', 'Restaurant needs lat and lng');

  const hash = await bcrypt.hash(b.password, 10);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const u = await c.query(
      `INSERT INTO users(role,name,email,password_hash) VALUES($1,$2,$3,$4) RETURNING id`,
      [b.role, b.name, b.email, hash]);
    const id = u.rows[0].id;
    if (b.role === 'restaurant')
      await c.query('INSERT INTO restaurants(id,lat,lng) VALUES($1,$2,$3)', [id, b.lat, b.lng]);
    if (b.role === 'rider')
      await c.query('INSERT INTO riders(id,capacity) VALUES($1,$2)', [id, b.capacity ?? 2]);
    await c.query('COMMIT');
    res.status(201).json({ id, role: b.role, token: signToken({ id, role: b.role }) });
  } catch (e: any) {
    await c.query('ROLLBACK');
    if (e.code === '23505') throw new ApiError(409, 'EMAIL_TAKEN', 'Email already registered');
    throw e;
  } finally {
    c.release();
  }
});

authRouter.post('/login', async (req, res) => {
  const b = z.object({ email: z.string().email(), password: z.string() }).parse(req.body);
  const r = await pool.query('SELECT id, role, password_hash FROM users WHERE email=$1', [b.email]);
  const u = r.rows[0];
  if (!u?.password_hash || !(await bcrypt.compare(b.password, u.password_hash)))
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  res.json({ id: u.id, role: u.role, token: signToken({ id: u.id, role: u.role }) });
});