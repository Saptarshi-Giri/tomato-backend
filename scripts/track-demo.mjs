import crypto from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const a = (await api('POST', '/api/eval/actors', null,
  { riders: 1, restaurants: 1, customers: 1, near: { lat: 20.29, lng: 85.82 }, rider_capacity: 2 })).body;
const [rider] = a.riders, [rest] = a.restaurants, [cust] = a.customers;
const ping = (lat, lng) => api('POST', `/api/riders/${rider.id}/location`, rider.token, { lat, lng });
const DEST = { lat: 20.30, lng: 85.83 };

await ping(20.29, 85.82);
const order = (await api('POST', '/api/orders', cust.token,
  { restaurant_id: rest.id, items: [{ name: 'Pizza', price: 250, qty: 2 }], dest: DEST },
  { 'Idempotency-Key': crypto.randomUUID() })).body;

const sse = await fetch(`${BASE}/api/orders/${order.id}/track`, { headers: { authorization: `Bearer ${cust.token}` } });
console.log('SSE status', sse.status);
(async () => {
  const dec = new TextDecoder();
  for await (const chunk of sse.body)
    for (const line of dec.decode(chunk).split('\n'))
      if (line.trim()) console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, line);
})();

await sleep(500);
const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 500 } });
const t = Math.floor(Date.now() / 1000);
const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
await fetch(`${BASE}/api/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, body: raw });
await sleep(500);
await api('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'READY' });

let offer;
while (!offer) { await sleep(300); offer = (await api('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers[0]; }
await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
await sleep(500);

for (let i = 0; i < 2; i++) { await ping(20.29, 85.82); await sleep(1000); }       // waiting at restaurant
await api('POST', `/api/orders/${order.id}/status`, rider.token, { status: 'PICKED_UP' });
for (let i = 1; i <= 6; i++) {                                                      // ride to customer
  await ping(20.29 + (DEST.lat - 20.29) * i / 6, 85.82 + (DEST.lng - 85.82) * i / 6);
  await sleep(1000);
}
await api('POST', `/api/orders/${order.id}/status`, rider.token, { status: 'DELIVERED' });
await sleep(1500);
process.exit(0);