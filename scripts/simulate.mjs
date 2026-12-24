import crypto from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = +(process.env.RIDERS ?? 100);
const ORDERS = +(process.env.ORDERS ?? 200);
const SPREAD_SEC = +(process.env.SPREAD_SEC ?? 60);   // orders arrive over this window
const CAP = +(process.env.CAP ?? 2);
const NEAR = { lat: 20.29, lng: 85.82 };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

async function api(method, path, token, body, headers = {}) {
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: 0, body: null };
  }
}

const stats = { created: 0, createFail: 0, payFail: 0, accepted: 0, delivered: 0, doubleAssign: 0, overCapacity: 0, rejects: {} };
const acceptedBy = new Map();   // orderId -> riderId (a second success is a double assignment)
const readyAt = new Map();
const assignLatency = [];
let placed = 0;

// ---------- riders ----------
async function riderTick(r) {
  const now = Date.now();
  if (now - r.lastPing >= 5000) {                        // ping every 5 s, random walk
    r.lastPing = now;
    r.lat += rnd(-0.001, 0.001); r.lng += rnd(-0.001, 0.001);
    await api('POST', `/api/riders/${r.id}/location`, r.token, { lat: r.lat, lng: r.lng });
  }

  const offers = (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body?.offers ?? [];
  for (const off of offers) {
    const res = await api('POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, r.token);
    if (res.status === 200) {
      stats.accepted++;
      if (acceptedBy.has(off.order_id)) stats.doubleAssign++;
      acceptedBy.set(off.order_id, r.id);
      assignLatency.push(Date.now() - (readyAt.get(off.order_id) ?? Date.now()));
      r.active.set(off.order_id, { stage: 'toPickup', at: Date.now() + rnd(3000, 6000) });
      if (r.active.size > CAP) stats.overCapacity++;
    } else {
      const k = res.body?.error?.code ?? res.status;
      stats.rejects[k] = (stats.rejects[k] ?? 0) + 1;
    }
  }

  for (const [oid, st] of r.active) {                    // pick up, ride, deliver
    if (Date.now() < st.at) continue;
    if (st.stage === 'toPickup') {
      await api('POST', `/api/orders/${oid}/status`, r.token, { status: 'PICKED_UP' });
      st.stage = 'toCustomer'; st.at = Date.now() + rnd(5000, 10000);
    } else {
      await api('POST', `/api/orders/${oid}/status`, r.token, { status: 'DELIVERED' });
      r.active.delete(oid); stats.delivered++;
    }
  }
}

// ---------- orders ----------
async function placeOrder(i, a) {
  const cust = a.customers[i % a.customers.length];
  const rest = a.restaurants[i % a.restaurants.length];
  const o = await api('POST', '/api/orders', cust.token, {
    restaurant_id: rest.id,
    items: [{ name: 'Pizza', price: 250, qty: 2 }],
    dest: { lat: NEAR.lat + rnd(-0.02, 0.02), lng: NEAR.lng + rnd(-0.02, 0.02) },
  }, { 'Idempotency-Key': crypto.randomUUID() });
  placed++;
  if (o.status !== 201) { stats.createFail++; return; }
  stats.created++;
  const id = o.body.id;

  const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: 500 } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const w = await fetch(`${BASE}/api/payments/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, body: raw,
  }).catch(() => ({ status: 0 }));
  if (w.status !== 200) { stats.payFail++; return; }

  await sleep(rnd(2000, 6000));                          // restaurant prep
  readyAt.set(id, Date.now());
  await api('POST', `/api/orders/${id}/status`, rest.token, { status: 'READY' });
}

// ---------- main ----------
const setup = await api('POST', '/api/eval/actors', null, {
  riders: RIDERS, restaurants: 20, customers: 50, near: NEAR, rider_capacity: CAP,
});
if (setup.status !== 201) { console.error('actors failed', setup.status, setup.body); process.exit(2); }
const a = setup.body;

const riders = a.riders.map(r => ({
  ...r, lat: NEAR.lat + rnd(-0.015, 0.015), lng: NEAR.lng + rnd(-0.015, 0.015), active: new Map(), lastPing: 0,
}));
console.log(`riders=${RIDERS} orders=${ORDERS} spread=${SPREAD_SEC}s capacity=${CAP}`);

let running = true;
const riderLoops = riders.map(async r => { while (running) { await riderTick(r); await sleep(1000); } });
const orderJobs = Array.from({ length: ORDERS }, (_, i) =>
  sleep((i * SPREAD_SEC * 1000) / ORDERS).then(() => placeOrder(i, a)));

const t0 = Date.now();
const deadline = t0 + (SPREAD_SEC + 240) * 1000;
const progress = setInterval(() =>
  console.log(`[+${Math.round((Date.now() - t0) / 1000)}s] placed=${placed} created=${stats.created} assigned=${stats.accepted} delivered=${stats.delivered}`), 10_000);

await Promise.all(orderJobs);
while (stats.delivered < stats.created && Date.now() < deadline) await sleep(1000);
running = false; clearInterval(progress);
await Promise.all(riderLoops);

const s = assignLatency.sort((x, y) => x - y);
const q = p => (s.length ? Math.round(s[Math.floor(p * (s.length - 1))] / 100) / 10 : 'n/a');
console.log('\n=== RESULT ===');
console.log(`orders created      : ${stats.created} / ${ORDERS} (create fail ${stats.createFail}, payment fail ${stats.payFail})`);
console.log(`assigned / delivered: ${stats.accepted} / ${stats.delivered}`);
console.log(`READY -> assigned   : p50 ${q(0.5)}s  p95 ${q(0.95)}s  max ${q(1)}s`);
console.log(`rejected accepts    : ${JSON.stringify(stats.rejects)}`);
console.log(`DOUBLE ASSIGNMENTS  : ${stats.doubleAssign}`);
console.log(`OVER CAPACITY       : ${stats.overCapacity}`);
const bad = stats.doubleAssign > 0 || stats.overCapacity > 0 || stats.delivered < stats.created;
console.log(bad ? 'FAIL' : 'PASS');
process.exit(bad ? 1 : 0);