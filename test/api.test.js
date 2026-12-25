// Integration tests against real Postgres and Redis.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildApp } from '../src/build-app.js';
import { loadConfig } from '../src/config.js';
import { sign } from '../src/modules/payments.js';

const secret = 'whsec_aiopen_r2_test';
let app;
let config;

before(async () => {
  config = loadConfig({
    enableEval: true, logger: false, rateLimit: false, webhookSecret: secret,
    queueName: `test-${randomUUID()}`, offerTimeoutMs: 800, dispatchRetryMs: 200, sweepMs: 300,
    llmApiKey: undefined,
  });
  app = await buildApp(config);
});
after(async () => app.close());
beforeEach(async () => {
  await app.services.db.query('TRUNCATE payment_events, offers, orders, riders, users CASCADE');
  await app.services.redis.flushdb();
});

const here = { lat: 9.9252, lng: 78.1198 };
const auth = (actor) => ({ authorization: `Bearer ${actor.token}` });
const call = async (method, url, actor, payload, headers = {}) => {
  const res = await app.inject({ method, url, payload, headers: { ...(actor && auth(actor)), ...headers } });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
};

const actors = async (riders = 1, restaurants = 1, customers = 1, capacity = 2) =>
  (await call('POST', '/api/eval/actors', null, { riders, restaurants, customers, near: here, rider_capacity: capacity })).body;

const ping = (rider, at = here) => call('POST', `/api/riders/${rider.id}/location`, rider, at);
const offers = async (rider) => (await call('GET', `/api/riders/${rider.id}/offers`, rider)).body.offers;
const accept = (rider, offerId) => call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider);
const setStatus = (actor, order, status) => call('POST', `/api/orders/${order.id}/status`, actor, { status });
const place = (a, key = randomUUID(), extra = {}) =>
  call('POST', '/api/orders', a.customers[0], { restaurant_id: a.restaurants[0].id, ...extra }, { 'idempotency-key': key });

function webhook(order, { id = randomUUID(), amount = order.total, key = secret, t } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount } });
  return call('POST', '/api/payments/webhook', null, raw, {
    'content-type': 'application/json', 'x-signature': sign(key, raw, t),
  });
}

async function readyOrder(a) {
  const order = (await place(a)).body;
  await webhook(order);
  await setStatus(a.restaurants[0], order, 'ACCEPTED');
  assert.equal((await setStatus(a.restaurants[0], order, 'READY')).status, 200);
  return order;
}

async function until(fn, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('condition not met in time');
}
const offerFor = (rider, order) => until(async () => (await offers(rider)).find((o) => o.order_id === order.id));

describe('orders and state machine', () => {
  test('concurrent requests with one Idempotency-Key create one order', async () => {
    const a = await actors();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => place(a, key)));
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal((await place(a, key, { items: [{ name: 'x', price: 5 }] })).status, 422);
  });

  test('illegal transitions, wrong roles and unpaid accept are rejected', async () => {
    const a = await actors();
    const order = (await place(a)).body;
    assert.equal((await setStatus(a.restaurants[0], order, 'READY')).body.error.code, 'ILLEGAL_TRANSITION');
    assert.equal((await setStatus(a.restaurants[0], order, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
    assert.equal((await setStatus(a.customers[0], order, 'ACCEPTED')).status, 403);
    const stranger = await actors(0, 1, 1);
    assert.equal((await call('GET', `/api/orders/${order.id}`, stranger.customers[0])).status, 403);
    assert.equal((await setStatus(a.customers[0], order, 'CANCELLED')).status, 200);
    assert.equal((await setStatus(a.restaurants[0], order, 'ACCEPTED')).status, 409);
  });

  test('errors share one shape', async () => {
    const a = await actors();
    for (const res of [
      await call('GET', '/nope'),
      await call('POST', '/api/orders', a.customers[0], {}),
      await call('POST', '/api/orders', null, {}, { 'idempotency-key': 'k' }),
      await ping(a.riders[0], { lat: 'x', lng: 1 }),
    ]) {
      assert.ok(res.status >= 400);
      assert.ok(res.body.error.code && res.body.error.message);
    }
  });
});

describe('payment webhook', () => {
  test('forged, stale and mismatched events change nothing', async () => {
    const a = await actors();
    const order = (await place(a)).body;
    assert.equal((await webhook(order, { key: 'wrong' })).status, 401);
    assert.equal((await webhook(order, { t: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
    assert.equal((await webhook(order, { amount: order.total - 1 })).status, 422);
    assert.equal((await call('GET', `/api/orders/${order.id}`, a.customers[0])).body.payment_status, 'PENDING');
  });

  test('parallel replays are applied once', async () => {
    const a = await actors();
    const order = (await place(a)).body;
    const id = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => webhook(order, { id })));
    assert.ok(results.every((r) => r.status === 200));
    assert.equal(results.filter((r) => r.body.duplicate === false).length, 1);
  });
});

describe('dispatch', () => {
  test('offers the nearest rider, then moves on after the timeout; late accept fails', async () => {
    const a = await actors(2);
    const [near, far] = a.riders;
    await ping(near);
    await ping(far, { lat: here.lat + 0.01, lng: here.lng });
    const order = await readyOrder(a);
    const first = await offerFor(near, order);
    assert.equal((await offers(far)).length, 0);
    const second = await offerFor(far, order);
    const late = await accept(near, first.offer_id);
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, 'OFFER_EXPIRED');
    assert.equal((await accept(far, second.offer_id)).body.rider_id, far.id);
  });

  test('parallel accepts and parallel dispatch give one rider per order', async () => {
    const a = await actors(5);
    await Promise.all(a.riders.map((r) => ping(r)));
    const order = await readyOrder(a);
    await Promise.all(Array.from({ length: 30 }, () => app.services.dispatch.dispatchOrder(order.id)));
    const live = (await Promise.all(a.riders.map(async (r) => (await offers(r)).map((o) => [r, o])))).flat();
    assert.equal(live.length, 1);
    const [rider, offer] = live[0];
    const results = await Promise.all(Array.from({ length: 10 }, () => accept(rider, offer.offer_id)));
    assert.ok(results.every((r) => r.status === 200));
    const row = await app.services.db.one('SELECT load, held FROM riders WHERE id = $1', [rider.id]);
    assert.deepEqual(row, { load: 1, held: 0 });
  });

  test('a rider never holds more than capacity', async () => {
    const a = await actors(1, 1, 1, 2);
    const rider = a.riders[0];
    await ping(rider);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await readyOrder(a)).id);
    await Promise.all(ids.map((id) => app.services.dispatch.dispatchOrder(id)));
    const live = await offers(rider);
    assert.equal(live.length, 2);
    const results = await Promise.all(live.map((o) => accept(rider, o.offer_id)));
    assert.ok(results.every((r) => r.status === 200));
    await Promise.all(ids.map((id) => app.services.dispatch.dispatchOrder(id)));
    assert.equal((await offers(rider)).length, 0);
    const route = (await call('GET', `/api/riders/${rider.id}/route`, rider)).body.stops;
    assert.deepEqual(route.map((s) => s.type), ['pickup', 'pickup', 'drop', 'drop']);
  });

  test('silent riders are offline', async () => {
    const a = await actors(1);
    await ping(a.riders[0]);
    await app.services.redis.zadd('riders:lastseen', Date.now() - 61_000, a.riders[0].id);
    assert.deepEqual(await app.services.locations.nearby(here, 5000), []);
    await app.services.locations.evictSilent();
    assert.equal(await app.services.redis.zcard('riders:geo'), 0);
  });

  test('delivery frees capacity', async () => {
    const a = await actors(1, 1, 1, 1);
    const rider = a.riders[0];
    await ping(rider);
    const order = await readyOrder(a);
    await accept(rider, (await offerFor(rider, order)).offer_id);
    const next = await readyOrder(a);
    await setStatus(rider, order, 'PICKED_UP');
    assert.equal((await setStatus(rider, order, 'DELIVERED')).status, 200);
    await offerFor(rider, next);
  });
});

describe('tracking and support', () => {
  test('SSE delivers snapshot, location and status events with an ETA', async () => {
    const a = await actors(1);
    const rider = a.riders[0];
    await ping(rider);
    const order = await readyOrder(a);
    await accept(rider, (await offerFor(rider, order)).offer_id);
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    const res = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`, { signal: abort.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    let text = '';
    const reading = (async () => {
      for await (const chunk of res.body) text += Buffer.from(chunk).toString();
    })().catch(() => {});
    await until(() => text.includes('event: snapshot'));
    await ping(rider, { lat: here.lat + 0.002, lng: here.lng });
    await until(() => text.includes('event: location'));
    await setStatus(rider, order, 'PICKED_UP');
    await until(() => text.includes('event: status'));
    assert.match(text, /"eta_seconds":\d+/);
    abort.abort();
    await reading;
  });

  test('support answers from real data and cannot read other orders', async () => {
    const a = await actors(0);
    const order = (await place(a)).body;
    const res = await call('POST', '/api/support/ask', a.customers[0], { question: 'where is my order?' });
    assert.equal(res.body.status, 'PLACED');
    assert.match(res.body.answer, /status: PLACED/);
    assert.ok(res.body.tool_calls.some((c) => c.tool === 'get_order_status'));
    const other = await actors(0);
    const denied = await call('POST', '/api/support/ask', other.customers[0], { question: 'why late?', order_id: order.id });
    assert.equal(denied.status, 404);
  });
});

describe('auth, bonus features and LLM path', () => {
  test('register, login and role checks', async () => {
    const body = { role: 'customer', name: 'A', email: 'a@example.com', password: 'password123' };
    assert.equal((await call('POST', '/api/auth/register', null, body)).status, 201);
    assert.equal((await call('POST', '/api/auth/register', null, body)).status, 409);
    assert.equal((await call('POST', '/api/auth/register', null, { ...body, role: 'admin' })).status, 400);
    const login = await call('POST', '/api/auth/login', null, { email: body.email, password: body.password });
    assert.equal(login.status, 200);
    assert.equal((await call('GET', '/api/ops/delays', login.body)).status, 403);
    const admin = { token: app.jwt.sign({ sub: randomUUID(), role: 'admin' }) };
    assert.deepEqual((await call('GET', '/api/ops/delays', admin)).body, { counts: {}, orders: [] });
  });

  test('batching prefers the rider already collecting from that restaurant', async () => {
    const a = await actors(2);
    const [first, second] = a.riders;
    await ping(first);
    const one = await readyOrder(a);
    await accept(first, (await offerFor(first, one)).offer_id);
    // The other rider is now slightly nearer than the one already assigned.
    const r = await app.services.db.one('SELECT lat, lng FROM users WHERE id = $1', [a.restaurants[0].id]);
    await ping(second, r);
    await ping(first, { lat: r.lat + 0.003, lng: r.lng });
    const two = await readyOrder(a);
    await offerFor(first, two);
  });

  test('rate limiting returns the standard error', async () => {
    const limited = await buildApp({ ...config, rateLimit: true, rateLimitPerMin: 3, runWorker: false });
    let res;
    for (let i = 0; i < 4; i++) res = await limited.inject({ url: '/health' });
    assert.equal(res.statusCode, 429);
    assert.equal(res.json().error.code, 'RATE_LIMITED');
    await limited.close();
  });

  test('LLM answers go through tools and invented statuses are discarded', async () => {
    let reply = 'Your order is PLACED and waiting for the restaurant.';
    const llm = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const { messages } = JSON.parse(raw);
        const answered = messages.some((m) => m.role === 'tool');
        const id = /[0-9a-f-]{36}/.exec(messages[1].content)[0];
        const message = answered ? { role: 'assistant', content: reply } : {
          role: 'assistant', content: null,
          tool_calls: [{ id: '1', type: 'function', function: { name: 'get_order_status', arguments: JSON.stringify({ order_id: id }) } }],
        };
        res.end(JSON.stringify({ choices: [{ message }] }));
      });
    });
    await new Promise((done) => llm.listen(0, done));
    Object.assign(config, { llmBaseUrl: `http://127.0.0.1:${llm.address().port}`, llmApiKey: 'test', llmModel: 'fake' });
    try {
      const a = await actors(0);
      await place(a);
      const ask = () => call('POST', '/api/support/ask', a.customers[0], { question: 'where is my order?' });
      assert.equal((await ask()).body.source, 'llm');
      reply = 'Good news, it has been DELIVERED!';
      const res = await ask();
      assert.equal(res.body.source, 'rules');
      assert.equal(res.body.status, 'PLACED');
    } finally {
      llm.close();
      config.llmApiKey = undefined;
    }
  });
});
