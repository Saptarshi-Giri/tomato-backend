import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { pool } from './db.js';
import { ApiError } from './errors.js';
import { canView } from './orders.js';
import { getRiderLocation } from './locations.js';
import { computeEta, type P } from './eta.js';

const sub = new Redis(process.env.REDIS_URL!);
sub.on('error', console.error);

type Loc = { lat: number; lng: number; ts: number };
interface Client {
  res: Response; orderId: string; status: string; createdAt: Date;
  rest: P; dest: P; riderId: string | null; loc: Loc | null;
}

const byOrder = new Map<string, Set<Client>>();
const byRider = new Map<string, Set<Client>>();

// subscribe to a Redis channel only while someone is watching it
function add(map: Map<string, Set<Client>>, key: string, channel: string, c: Client) {
  let s = map.get(key);
  if (!s) { s = new Set(); map.set(key, s); sub.subscribe(channel).catch(console.error); }
  s.add(c);
}
function remove(map: Map<string, Set<Client>>, key: string, channel: string, c: Client) {
  const s = map.get(key);
  if (!s) return;
  s.delete(c);
  if (!s.size) { map.delete(key); sub.unsubscribe(channel).catch(console.error); }
}

function view(c: Client) {
  const eta = computeEta({ status: c.status, createdAt: c.createdAt, rest: c.rest, dest: c.dest, rider: c.loc });
  return {
    order_id: c.orderId,
    status: c.status,
    rider_id: c.riderId,
    rider_location: c.loc ? { lat: c.loc.lat, lng: c.loc.lng, ts: c.loc.ts } : null,
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
  };
}

function send(c: Client, event: string, data: unknown) {
  if (c.res.writableEnded || c.res.destroyed) return;
  c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function onOrderEvent(c: Client, d: { status: string; rider_id: string | null }) {
  c.status = d.status;
  if (d.rider_id !== c.riderId) {
    if (c.riderId) remove(byRider, c.riderId, `rider-loc:${c.riderId}`, c);
    c.riderId = d.rider_id;
    c.loc = d.rider_id ? await getRiderLocation(d.rider_id) : null;
    if (d.rider_id) add(byRider, d.rider_id, `rider-loc:${d.rider_id}`, c);
  }
  send(c, 'status', view(c));
}

sub.on('message', (channel, msg) => {
  const data = JSON.parse(msg);
  if (channel.startsWith('rider-loc:')) {
    for (const c of byRider.get(channel.slice(10)) ?? []) {
      c.loc = data;
      send(c, 'location', view(c));          // location + fresh ETA
    }
  } else if (channel.startsWith('order-evt:')) {
    for (const c of byOrder.get(channel.slice(10)) ?? []) onOrderEvent(c, data).catch(console.error);
  }
});

export async function openTrack(req: Request, res: Response, orderId: string) {
  const r = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id=$1`, [orderId]);
  const o = r.rows[0];
  if (!o || !canView(o, req.user!)) throw new ApiError(404, 'NOT_FOUND', 'Order not found');

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const c: Client = {
    res, orderId, status: o.status, createdAt: o.created_at,
    rest: { lat: o.rest_lat, lng: o.rest_lng }, dest: { lat: o.dest_lat, lng: o.dest_lng },
    riderId: o.rider_id, loc: o.rider_id ? await getRiderLocation(o.rider_id) : null,
  };
  add(byOrder, orderId, `order-evt:${orderId}`, c);
  if (c.riderId) add(byRider, c.riderId, `rider-loc:${c.riderId}`, c);
  send(c, 'snapshot', view(c));

  // every 15 s: keep-alive, ETA refresh, and self-heal if a pub/sub message was missed
  const hb = setInterval(async () => {
    try {
      const cur = (await pool.query('SELECT status, rider_id FROM orders WHERE id=$1', [orderId])).rows[0];
      if (cur && (cur.status !== c.status || cur.rider_id !== c.riderId)) await onOrderEvent(c, cur);
      else send(c, 'eta', view(c));
    } catch (e) { console.error(e); }
  }, 15_000);

  req.on('close', () => {
    clearInterval(hb);
    remove(byOrder, orderId, `order-evt:${orderId}`, c);
    if (c.riderId) remove(byRider, c.riderId, `rider-loc:${c.riderId}`, c);
  });
}