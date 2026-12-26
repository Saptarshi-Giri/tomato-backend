import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';

const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NEAR = { lat: 20.29, lng: 85.82 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
// const created: string[] = [];

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function actors(riders: number, restaurants: number, customers: number, cap = 2) {
  const r = await api('POST', '/api/eval/actors', undefined,
    { riders, restaurants, customers, near: NEAR, rider_capacity: cap });
  expect(r.status).toBe(201);
  return r.body as { riders: any[]; restaurants: any[]; customers: any[] };
}

const ping = (r: any) =>
  api('POST', `/api/riders/${r.id}/location`, r.token,
    { lat: NEAR.lat + Math.random() * 0.002, lng: NEAR.lng + Math.random() * 0.002 });

async function readyOrder(cust: any, rest: any) {
  const o = await api('POST', '/api/orders', cust.token, {
    restaurant_id: rest.id, items: [{ name: 'Pizza', price: 250, qty: 2 }], dest: { lat: 20.3, lng: 85.83 },
  }, { 'Idempotency-Key': crypto.randomUUID() });
  expect(o.status).toBe(201);
  const id = o.body.id as string;

  const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: 500 } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const w = await fetch(`${BASE}/api/payments/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, body: raw,
  });
  expect(w.status).toBe(200);

  const s = await api('POST', `/api/orders/${id}/status`, rest.token, { status: 'READY' });
  expect(s.status).toBe(200);
  return id;
}

async function waitFor<T>(fn: () => Promise<T | undefined>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  return undefined;
}

const offersOf = async (r: any) =>
  (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers as { offer_id: string; order_id: string }[];
const accept = (r: any, offerId: string) =>
  api('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);

describe('dispatch races', () => {
  it('parallel accepts of one offer: exactly one wins', async () => {
    const a = await actors(1, 1, 1);
    const [rider] = a.riders;
    await ping(rider);
    const oid = await readyOrder(a.customers[0], a.restaurants[0]);

    const offer = await waitFor(async () => (await offersOf(rider))[0], 10_000);
    expect(offer).toBeDefined();

    const rs = await Promise.all(Array.from({ length: 10 }, () => accept(rider, offer!.offer_id)));
    expect(rs.filter(r => r.status === 200)).toHaveLength(1);
    expect(rs.filter(r => r.status === 409)).toHaveLength(9);

    const o = await api('GET', `/api/orders/${oid}`, a.customers[0].token);
    expect(o.body.rider_id).toBe(rider.id);
  });

  it('never exceeds rider capacity, and frees it after delivery', async () => {
    const a = await actors(1, 1, 1, 2);
    const [rider] = a.riders;
    await ping(rider);
    const created: string[] = [];
    for (let i = 0; i < 5; i++) created.push(await readyOrder(a.customers[0], a.restaurants[0]));
    await sleep(3000);

    const offers = await offersOf(rider);
    expect(offers).toHaveLength(2);                       // capacity 2, 5 orders ready

    const rs = await Promise.all(offers.flatMap(o => [1, 2, 3].map(() => accept(rider, o.offer_id))));
    expect(rs.filter(r => r.status === 200)).toHaveLength(2);

    await sleep(6000);                                    // sweeper retries the other 3 orders
    expect(await offersOf(rider)).toHaveLength(0);        // rider is full

    for (const status of ['PICKED_UP', 'DELIVERED'])
      expect((await api('POST', `/api/orders/${offers[0].order_id}/status`, rider.token, { status })).status).toBe(200);

    await ping(rider);
    const next = await waitFor(async () => (await offersOf(rider))[0], 15_000);
    expect(next).toBeDefined();                           // slot freed, a new offer appears
    expect((await accept(rider, next!.offer_id)).status).toBe(200);

    await sleep(6000);
    expect(await offersOf(rider)).toHaveLength(0);        // full again
    
    // cleanup: cancel leftovers so they can't leak into later tests (409 on finished orders is fine)
    for (const id of created)
      await api('POST', `/api/orders/${id}/status`, a.restaurants[0].token, { status: 'CANCELLED' });
  });

  it('parallel dispatch: no double assignment, no over-capacity', async () => {
    const R = 10, O = 30, CAP = 2;
    const a = await actors(R, 5, 10, CAP);
    await Promise.all(a.riders.map(ping));

    const owner = new Map<string, any>();
    const oids = await Promise.all(Array.from({ length: O }, async (_, i) => {
      const cust = a.customers[i % 10];
      const id = await readyOrder(cust, a.restaurants[i % 5]);
      owner.set(id, cust);
      return id;
    }));

    const wins: { order: string; rider: string }[] = [];
    const target = R * CAP;
    const deadline = Date.now() + 45_000;
    await Promise.all(a.riders.map(async r => {
      let lastPing = Date.now();
      while (Date.now() < deadline && wins.length < target) {
        if (Date.now() - lastPing > 4000) { await ping(r); lastPing = Date.now(); }
        const offers = await offersOf(r);
        await Promise.all(offers.map(async o => {
          const res = await accept(r, o.offer_id);
          if (res.status === 200) wins.push({ order: o.order_id, rider: r.id });
        }));
        await sleep(200);
      }
    }));
    await sleep(3000);

        expect(new Set(wins.map(w => w.order)).size).toBe(wins.length);   // no order won twice
    expect(wins.length).toBe(target);                                  // all 20 slots filled

    const perRider = new Map<string, number>();                        // capacity, from accepted offers
    for (const w of wins) perRider.set(w.rider, (perRider.get(w.rider) ?? 0) + 1);
    for (const n of perRider.values()) expect(n).toBeLessThanOrEqual(CAP);

    // ground truth from the API, for this test's own orders only
    const assignedTo = new Map<string, string>();
    for (const id of oids) {
      let o = await api('GET', `/api/orders/${id}`, owner.get(id).token);
      for (let i = 0; i < 3 && o.status !== 200; i++) {      // tolerate a transient failure
        await sleep(1000);
        o = await api('GET', `/api/orders/${id}`, owner.get(id).token);
      }
      expect(o.status, `GET ${id} -> ${JSON.stringify(o.body)}`).toBe(200);
      if (o.body.rider_id) assignedTo.set(id, o.body.rider_id);
    }
    const own = wins.filter(w => owner.has(w.order));
    expect(assignedTo.size).toBe(own.length);
    for (const w of own) expect(assignedTo.get(w.order)).toBe(w.rider);
  });
});