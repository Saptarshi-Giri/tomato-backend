import { pool } from '../db.js';
import { getRiderLocation, OFFLINE_MS } from '../locations.js';
import { computeEta } from '../eta.js';
import { canView } from '../orders.js';
import type { AuthUser } from '../auth.js';

const idProp = { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] };
export const TOOL_DEFS = [
  { name: 'get_order_status', description: 'Current status, payment status and timestamps of an order.', input_schema: idProp },
  { name: 'get_rider_location', description: 'Assigned rider position and whether the rider is online.', input_schema: idProp },
  { name: 'get_eta', description: 'Estimated time of arrival for an order, in seconds.', input_schema: idProp },
  { name: 'get_order_timeline', description: 'Timeline: placed, paid, ready, and every rider offer with its outcome.', input_schema: idProp },
  { name: 'classify_delay', description: 'Deterministic delay analysis: returns whether the order is delayed and reason codes.', input_schema: idProp },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const age = (d: Date | string | null | undefined) => (d ? (Date.now() - new Date(d).getTime()) / 1000 : null);

export async function loadOrder(id: string) {
  if (!UUID.test(id)) return undefined;
  const r = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id=$1`, [id]);
  return r.rows[0];
}

async function riderState(o: any) {
  if (!o.rider_id) return { assigned: false as const };
  const loc = await getRiderLocation(o.rider_id);
  const online = !!loc && Date.now() - loc.ts <= OFFLINE_MS;
  return { assigned: true as const, loc, online };
}

// thresholds (seconds)
const PAYMENT_PENDING = 300, PREP_MAX = 1200, UNASSIGNED = 120, PICKUP_MAX = 900, DELIVERY_MAX = 2700;

export async function classify(o: any) {
  const reasons: { code: string; detail: string }[] = [];
  const offers = (await pool.query(
    `SELECT status, count(*)::int AS n FROM offers WHERE order_id=$1 GROUP BY status`, [o.id])).rows;
  const expired = offers.find(x => x.status === 'EXPIRED')?.n ?? 0;
  const totalOffers = offers.reduce((s, x) => s + x.n, 0);
  const paidAt = (await pool.query(
    `SELECT received_at FROM payment_events WHERE order_id=$1 ORDER BY received_at LIMIT 1`, [o.id])).rows[0]?.received_at;
  const rider = await riderState(o);

  if (o.status === 'PLACED' && o.payment_status !== 'PAID' && age(o.created_at)! > PAYMENT_PENDING)
    reasons.push({ code: 'PAYMENT_PENDING', detail: `payment not confirmed ${Math.round(age(o.created_at)!)}s after placing` });
  if (o.status === 'ACCEPTED' && paidAt && age(paidAt)! > PREP_MAX)
    reasons.push({ code: 'RESTAURANT_PREP_DELAY', detail: `restaurant has not marked ready ${Math.round(age(paidAt)!)}s after acceptance` });
  if (o.status === 'READY' && !o.rider_id && age(o.ready_at)! > UNASSIGNED) {
    reasons.push(totalOffers === 0
      ? { code: 'NO_RIDER_AVAILABLE', detail: `no rider offered after ${Math.round(age(o.ready_at)!)}s` }
      : { code: 'OFFER_TIMEOUTS', detail: `${expired} rider offer(s) expired without acceptance` });
  }
  if (o.status === 'READY' && o.rider_id && age(o.ready_at)! > PICKUP_MAX)
    reasons.push({ code: 'PICKUP_DELAY', detail: `rider assigned but order not picked up ${Math.round(age(o.ready_at)!)}s after ready` });
  if (['READY', 'PICKED_UP'].includes(o.status) && rider.assigned && !rider.online)
    reasons.push({ code: 'RIDER_OFFLINE', detail: 'assigned rider has not sent a location for over 60 seconds' });
  if (o.status === 'PICKED_UP' && age(o.updated_at)! > DELIVERY_MAX)
    reasons.push({ code: 'DELIVERY_DELAY', detail: `in transit ${Math.round(age(o.updated_at)!)}s since pickup` });

  return { delayed: reasons.length > 0, reasons };
}

export async function runTool(name: string, input: any, user: AuthUser) {
  const o = await loadOrder(String(input?.order_id ?? ''));
  if (!o || !canView(o, user)) return { error: 'ORDER_NOT_FOUND' };

  switch (name) {
    case 'get_order_status':
      return {
        order_id: o.id, status: o.status, payment_status: o.payment_status, total: Number(o.total),
        rider_assigned: !!o.rider_id, placed_at: o.created_at, last_update_at: o.updated_at,
      };
    case 'get_rider_location': {
      const r = await riderState(o);
      if (!r.assigned) return { rider_assigned: false };
      return {
        rider_assigned: true, online: r.online,
        lat: r.loc?.lat ?? null, lng: r.loc?.lng ?? null,
        last_seen_seconds_ago: r.loc ? Math.round(age(new Date(r.loc.ts))!) : null,
      };
    }
    case 'get_eta': {
      const r = await riderState(o);
      const eta = computeEta({
        status: o.status, createdAt: o.created_at,
        rest: { lat: o.rest_lat, lng: o.rest_lng }, dest: { lat: o.dest_lat, lng: o.dest_lng },
        rider: r.assigned && r.loc ? r.loc : null,
      });
      return { eta_seconds: eta, eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString() };
    }
    case 'get_order_timeline': {
      const offers = (await pool.query(
        `SELECT created_at AS offered_at, status FROM offers WHERE order_id=$1 ORDER BY created_at`, [o.id])).rows;
      const paid = (await pool.query(
        `SELECT received_at FROM payment_events WHERE order_id=$1 ORDER BY received_at LIMIT 1`, [o.id])).rows[0];
      return { placed_at: o.created_at, paid_at: paid?.received_at ?? null, ready_at: o.ready_at, offers };
    }
    case 'classify_delay':
      return classify(o);
    default:
      return { error: 'UNKNOWN_TOOL' };
  }
}

// ops view: every active order with delay reasons + counts per reason
export async function delaySummary() {
  const ids = (await pool.query(
    `SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 200`)).rows;
  const all = await Promise.all(ids.map(async ({ id }) => {
    const o = await loadOrder(id);
    return { order_id: id, status: o.status, ...(await classify(o)) };
  }));
  const delayed = all.filter(x => x.delayed);
  const summary: Record<string, number> = {};
  for (const d of delayed) for (const r of d.reasons) summary[r.code] = (summary[r.code] ?? 0) + 1;
  return { checked: all.length, delayed: delayed.length, summary, orders: delayed };
}