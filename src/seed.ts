import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { pool } from './db.js';

const email = process.env.ADMIN_EMAIL, pw = process.env.ADMIN_PASSWORD;
if (!email || !pw) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD are required');
await pool.query(
  `INSERT INTO users(role,name,email,password_hash) VALUES('admin','Admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
  [email, await bcrypt.hash(pw, 10)]);
console.log('admin ready');
await pool.end();