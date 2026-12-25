// Load simulator. Needs a running server with ENABLE_EVAL=true.
//   BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=200 DURATION=120 npm run simulate
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const env = (k, d) => Number(process.env[k] ?? d);
const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = env('RIDERS', 100);
const ORDERS = env('ORDERS', 200);
const DURATION = env('DURATION', 120);
const near = { lat: 9.9252, lng: 78.1198 };

const stats = { delivered: 0, accepted: 0, errors: 0, expired: 0, latencies: [] };
const winners = new Map(); // order -> riders whose accept succeeded
const carrying = new Map(); // rider -> orders held right now
let maxCarried = 0;

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const must = async (...args) => {
  const res = await call(...args);
  if (res.status >= 300) throw new Error(`${args[0]} ${args[1]} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

const actors = await must('POST', '/api/eval/actors', null, {
  riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: 2,
});
const readyAt = new Map();
const customerOf = new Map();
let running = true;

async function riderLoop(rider) {
  const at = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  const mine = new Map(); // order -> time to finish
  let lastPing = 0;
  carrying.set(rider.id, mine);
  while (running) {
    try {
      if (Date.now() - lastPing >= 5000) {
        at.lat += (Math.random() - 0.5) * 0.0004;
        at.lng += (Math.random() - 0.5) * 0.0004;
        await must('POST', `/api/riders/${rider.id}/location`, rider.token, at);
        lastPing = Date.now();
      }
      const { offers } = await must('GET', `/api/riders/${rider.id}/offers`, rider.token);
      for (const offer of offers) {
        const res = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
        if (res.status !== 200) { stats.expired++; continue; }
        stats.accepted++;
        winners.set(offer.order_id, (winners.get(offer.order_id) ?? new Set()).add(rider.id));
        mine.set(offer.order_id, Date.now() + 8000 + Math.random() * 8000);
        maxCarried = Math.max(maxCarried, mine.size);
        stats.latencies.push(Date.now() - readyAt.get(offer.order_id));
      }
      for (const [orderId, due] of mine) {
        if (Date.now() < due) continue;
        mine.delete(orderId);
        await must('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'PICKED_UP' });
        await must('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'DELIVERED' });
        stats.delivered++;
      }
    } catch (err) {
      stats.errors++;
      console.error(err.message);
    }
    await sleep(500 + Math.random() * 500);
  }
}

async function placeOrder(i) {
  const customer = actors.customers[i % actors.customers.length];
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const order = await must('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'meal', quantity: 1, price: 150 }] },
    { 'idempotency-key': randomUUID() });
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  await must('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${v1}` });
  await must('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  readyAt.set(order.id, Date.now());
  customerOf.set(order.id, customer);
  await must('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
}

const riders = actors.riders.map(riderLoop);
await sleep(1500);
console.log(`${RIDERS} riders online, creating ${ORDERS} orders over ${DURATION}s`);
const created = [];
for (let i = 0; i < ORDERS; i++) {
  created.push(placeOrder(i).catch((e) => { stats.errors++; console.error(e.message); }));
  await sleep((DURATION * 1000) / ORDERS);
}
await Promise.all(created);
for (const end = Date.now() + 90_000; stats.delivered < ORDERS && Date.now() < end; ) await sleep(1000);
running = false;
await Promise.all(riders);

const sorted = stats.latencies.sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const double = [...winners.values()].filter((s) => s.size > 1).length;
const report = {
  orders: ORDERS, accepted: stats.accepted, delivered: stats.delivered,
  double_assigned: double, max_orders_on_one_rider: maxCarried,
  ready_to_assigned_ms: { p50: pct(0.5), p95: pct(0.95), max: sorted.at(-1) },
  rejected_accepts: stats.expired, errors: stats.errors,
};
console.log(JSON.stringify(report, null, 2));
process.exit(double || maxCarried > 2 || stats.errors || stats.delivered < ORDERS ? 1 : 0);
