import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { pool } from './db.js';

const sql = await readFile('src/schema.sql', 'utf8');
await pool.query(sql);
console.log('schema applied');
await pool.end();