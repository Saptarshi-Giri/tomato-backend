import { Worker } from 'bullmq';
import { pool } from './db.js';
import { ApiError } from './errors.js';
import { nearestOnlineRiders } from './locations.js';
import { queueConnection, enqueueDispatch, scheduleExpiry } from './queue.js';
import { publishOrderEvent } from './events.js';

const OFFER_TTL_MS = 30_000;
const RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM ?? 5);

// returns the offer, null (rider has no free capacity), or 'STOP' (order gone or already has a live offer)
async function tryOffer(orderId: string, riderId: string) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // lock order first, then rider (same order everywhere, so no deadlocks)
    const o = (await c.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
    if (!o || o.status !== 'READY' || o.rider_id) { await c.query('ROLLBACK'); return 'STOP'; }

    const r = (await c.query('SELECT capacity, active_count FROM riders WHERE id=$1 FOR UPDATE', [riderId])).rows[0];
    const pend = (await c.query(
      `SELECT count(*)::int AS n FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > now()`,
      [riderId])).rows[0].n;
    if (!r || r.active_count + pend >= r.capacity) { await c.query('ROLLBACK'); return null; }

    const ins = await c.query(
      `INSERT INTO offers(order_id, rider_id, expires_at)
       VALUES($1,$2, now() + interval '30 seconds') RETURNING id`, [orderId, riderId]);
    await c.query('COMMIT');
    // publishOrderEvent(of.order_id, 'READY', riderId).catch(console.error);
    return ins.rows[0] as { id: string };
  } catch (e: any) {
    await c.query('ROLLBACK');
    if (e.code === '23505') return 'STOP';   // unique index: order already has a live offer
    throw e;
  } finally {
    c.release();
  }
}

export async function dispatchOrder(orderId: string) {
  await pool.query(
    `UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING' AND expires_at <= now()`,
    [orderId]);

  const o = (await pool.query(
    `SELECT o.status, o.rider_id, r.lat, r.lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id=$1`, [orderId])).rows[0];
  if (!o || o.status !== 'READY' || o.rider_id) return;

  // don't re-offer to riders who already got this order in the last 2 min
  const tried = new Set((await pool.query(
    `SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > now() - interval '2 minutes'`,
    [orderId])).rows.map(r => r.rider_id));

  const candidates = (await nearestOnlineRiders(o.lat, o.lng, RADIUS_KM, 30)).filter(c => !tried.has(c.id));
  for (const cand of candidates) {
    const res = await tryOffer(orderId, cand.id);
    if (res === 'STOP') return;
    if (res) { await scheduleExpiry(res.id, OFFER_TTL_MS + 250); return; }
  }
  // no candidate: the sweeper retries in a few seconds
}

export async function expireOffer(offerId: string) {
  const r = await pool.query(
    `UPDATE offers SET status='EXPIRED'
      WHERE id=$1 AND status='PENDING' AND expires_at <= now() RETURNING order_id`, [offerId]);
  if (r.rows[0]) await enqueueDispatch(r.rows[0].order_id);   // next rider
}

export async function acceptOffer(riderId: string, offerId: string) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const of = (await c.query(
      `SELECT *, (expires_at <= now()) AS expired FROM offers WHERE id=$1 AND rider_id=$2 FOR UPDATE`,
      [offerId, riderId])).rows[0];
    if (!of) throw new ApiError(404, 'NOT_FOUND', 'Offer not found');

    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [of.order_id])).rows[0];

    if (of.status === 'EXPIRED' || (of.status === 'PENDING' && of.expired))
      throw new ApiError(409, 'OFFER_EXPIRED', 'Offer expired');
    if (of.status !== 'PENDING')
      throw new ApiError(409, 'OFFER_NOT_PENDING', `Offer is ${of.status}`);
    if (o.status !== 'READY' || o.rider_id)
      throw new ApiError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');

    // atomic capacity check; the CHECK constraint is the last line of defence
    const cap = await c.query(
      `UPDATE riders SET active_count = active_count + 1
        WHERE id=$1 AND active_count < capacity RETURNING id`, [riderId]);
    if (!cap.rows[0]) throw new ApiError(409, 'CAPACITY_FULL', 'Rider is at capacity');

    const upd = await c.query(
      `UPDATE orders SET rider_id=$1, updated_at=now()
        WHERE id=$2 AND rider_id IS NULL AND status='READY' RETURNING id`, [riderId, of.order_id]);
    if (!upd.rows[0]) throw new ApiError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');

    await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    await c.query('COMMIT');
    publishOrderEvent(of.order_id, 'READY', riderId).catch(console.error);
    return { offer_id: offerId, order_id: of.order_id, status: 'ACCEPTED' };
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export async function listOffers(riderId: string) {
  const r = await pool.query(
    `SELECT id AS offer_id, order_id FROM offers
      WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [riderId]);
  return { offers: r.rows };
}

export function startDispatchWorker() {
  const w = new Worker('dispatch', async job => {
    if (job.name === 'dispatch') await dispatchOrder(job.data.orderId);
    else if (job.name === 'expire') await expireOffer(job.data.offerId);
  }, { connection: queueConnection, concurrency: 20 });
  w.on('failed', (j, e) => console.error('job failed', j?.name, e));
}

// safety net + retry loop: READY orders with no live offer get (re)queued
export function startDispatchSweeper() {
  setInterval(async () => {
    try {
      const r = await pool.query(
        `SELECT o.id FROM orders o
          WHERE o.status='READY' AND o.rider_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM offers f
                             WHERE f.order_id=o.id AND f.status='PENDING' AND f.expires_at > now())
          LIMIT 500`);
      await Promise.all(r.rows.map(x => enqueueDispatch(x.id)));
    } catch (e) { console.error('sweeper', e); }
  }, 5_000).unref();
}