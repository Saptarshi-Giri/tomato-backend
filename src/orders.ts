import { pool } from './db.js';
import { ApiError } from './errors.js';
import type { AuthUser } from './auth.js';
import { enqueueDispatch } from './queue.js';
import { publishOrderEvent } from './events.js';

const FLOW: Record<string, string[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const formatOrder = (o: any) => ({
  id: o.id,
  status: o.status,
  total: Number(o.total),
  payment_status: o.payment_status,
  customer_id: o.customer_id,
  restaurant_id: o.restaurant_id,
  rider_id: o.rider_id,
  items: o.items,
  dest: { lat: o.dest_lat, lng: o.dest_lng },
  created_at: o.created_at,
  updated_at: o.updated_at,
});

export const canView = (o: any, u: AuthUser) =>
  u.role === 'admin' ||
  (u.role === 'customer' && o.customer_id === u.id) ||
  (u.role === 'restaurant' && o.restaurant_id === u.id) ||
  (u.role === 'rider' && o.rider_id === u.id);

function assertActor(o: any, u: AuthUser, to: string) {
  const ok =
    u.role === 'admin' ||
    (['ACCEPTED', 'READY'].includes(to) && u.role === 'restaurant' && o.restaurant_id === u.id) ||
    (['PICKED_UP', 'DELIVERED'].includes(to) && u.role === 'rider' && o.rider_id === u.id) ||
    (to === 'CANCELLED' &&
      ((u.role === 'customer' && o.customer_id === u.id) ||
        (u.role === 'restaurant' && o.restaurant_id === u.id)));
  if (!ok) throw new ApiError(403, 'FORBIDDEN', 'Not allowed to make this transition');
}

export async function transition(orderId: string, user: AuthUser, to: string) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const o = rows[0];
    if (!o) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
    assertActor(o, user, to);

    // repeated ACCEPTED is a no-op (webhook may already have accepted it)
    if (o.status === 'ACCEPTED' && to === 'ACCEPTED') {
      await c.query('COMMIT');
      return formatOrder(o);
    }
    if (!FLOW[o.status]?.includes(to))
      throw new ApiError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID')
      throw new ApiError(409, 'PAYMENT_REQUIRED', 'Order is not paid');
    if (to === 'CANCELLED' && user.role === 'customer' && !['PLACED', 'ACCEPTED'].includes(o.status))
      throw new ApiError(409, 'ILLEGAL_TRANSITION', 'Customer cannot cancel after the order is ready');

    const u = await c.query(
      `UPDATE orders SET status=$2, updated_at=now(),
         ready_at = CASE WHEN $2='READY' THEN now() ELSE ready_at END
       WHERE id=$1 RETURNING *`, [orderId, to]);

    if (to === 'CANCELLED')
      await c.query(`UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING'`, [orderId]);
    if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id)
      await c.query(`UPDATE riders SET active_count = active_count - 1 WHERE id=$1 AND active_count > 0`, [o.rider_id]);

    await c.query('COMMIT');
    publishOrderEvent(orderId, u.rows[0].status, u.rows[0].rider_id).catch(console.error);
    if (to === 'READY') enqueueDispatch(orderId).catch(console.error); // sweeper recovers if this fails
    return formatOrder(u.rows[0]);
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}