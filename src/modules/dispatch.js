// Offer lifecycle. Lock order is always: order row, then rider row. Never the reverse.
import { Queue, Worker } from 'bullmq';
import { conflict, notFound } from '../errors.js';
import { haversineM } from './locations.js';

export function createDispatch({ db, redisFactory, locations, tracking, config, log }) {
  const queue = new Queue(config.queueName, {
    connection: redisFactory(),
    defaultJobOptions: { removeOnComplete: true, removeOnFail: 1000, attempts: 3, backoff: { type: 'fixed', delay: 500 } },
  });
  let worker;
  let sweeper;

  // Deduplication only collapses duplicate "please dispatch" jobs for one order.
  const enqueue = (orderId, delay = 0) =>
    queue.add('dispatch', { orderId }, {
      delay,
      ...(delay && { deduplication: { id: `retry-${orderId}`, ttl: delay } }),
    });

  async function candidates(order, pickup) {
    let near = await locations.nearby(pickup, config.dispatchRadiusM);
    if (!near.length) return [];
    const ids = near.map((r) => r.id);

    const free = new Set(
      (await db.query('SELECT id FROM riders WHERE id = ANY($1) AND load + held < capacity', [ids])).map((r) => r.id),
    );
    // How long ago each rider last had an offer for this order.
    const tried = new Map(
      (await db.query(
        `SELECT rider_id, min(extract(epoch FROM clock_timestamp() - coalesce(resolved_at, created_at)) * 1000) AS latest
           FROM offers WHERE order_id = $1 GROUP BY rider_id`,
        [order.id],
      )).map((r) => [r.rider_id, Number(r.latest)]),
    );
    near = near.filter((r) => free.has(r.id));
    let list = near.filter((r) => !tried.has(r.id));
    // Everyone has had a turn: start again, but only with riders not asked recently.
    if (!list.length) list = near.filter((r) => tried.get(r.id) >= config.reofferAfterMs);

    if (config.batching && list.length > 1) {
      // Prefer a rider already collecting from this restaurant for a nearby drop,
      // as long as they are not much farther than the nearest free rider.
      const partners = await db.query(
        `SELECT rider_id, drop_lat, drop_lng FROM orders
          WHERE restaurant_id = $1 AND status = 'READY' AND rider_id = ANY($2)`,
        [order.restaurant_id, list.map((r) => r.id)],
      );
      const drop = { lat: order.drop_lat, lng: order.drop_lng };
      const batchable = new Set(
        partners
          .filter((p) => haversineM(drop, { lat: p.drop_lat, lng: p.drop_lng }) <= config.batchDropKm * 1000)
          .map((p) => p.rider_id),
      );
      const limit = list[0].distanceM + config.batchDetourM;
      const score = (r) => (batchable.has(r.id) && r.distanceM <= limit ? 0 : 1);
      list.sort((a, b) => score(a) - score(b) || a.distanceM - b.distanceM);
    }
    return list;
  }

  /** Try to create one offer. Returns 'offered', 'skip' (rider full) or 'stop' (order needs no offer). */
  function tryOffer(orderId, riderId) {
    return db.tx(async (q) => {
      const order = await q.one('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!order || order.status !== 'READY' || order.rider_id) return { result: 'stop' };
      if (await q.one(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId])) {
        return { result: 'stop' };
      }
      // Atomic capacity reservation: a concurrent transaction waits on the row lock,
      // then re-evaluates the WHERE clause against the committed values.
      const reserved = await q.one(
        'UPDATE riders SET held = held + 1 WHERE id = $1 AND load + held < capacity RETURNING id',
        [riderId],
      );
      if (!reserved) return { result: 'skip' };
      const offer = await q.one(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
        [orderId, riderId, config.offerTimeoutMs / 1000],
      );
      return { result: 'offered', offerId: offer.id };
    });
  }

  async function dispatchOrder(orderId) {
    const order = await db.one(
      `SELECT o.*, r.lat AS pickup_lat, r.lng AS pickup_lng FROM orders o
         JOIN users r ON r.id = o.restaurant_id WHERE o.id = $1`,
      [orderId],
    );
    if (!order || order.status !== 'READY' || order.rider_id) return null;
    if (await db.one(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId])) return null;

    for (const rider of await candidates(order, { lat: order.pickup_lat, lng: order.pickup_lng })) {
      const { result, offerId } = await tryOffer(orderId, rider.id);
      if (result === 'stop') return null;
      if (result === 'offered') {
        await queue.add('expire', { offerId }, { delay: config.offerTimeoutMs + 50 });
        return { offerId, riderId: rider.id };
      }
    }
    await enqueue(orderId, config.dispatchRetryMs);
    return null;
  }

  async function expireOffer(offerId) {
    const offer = await db.one('SELECT order_id FROM offers WHERE id = $1', [offerId]);
    if (!offer) return false;
    const expired = await db.tx(async (q) => {
      await q('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [offer.order_id]);
      const row = await q.one(
        `UPDATE offers SET status = 'EXPIRED', resolved_at = clock_timestamp()
          WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp() RETURNING rider_id`,
        [offerId],
      );
      if (row) await q('UPDATE riders SET held = held - 1 WHERE id = $1', [row.rider_id]);
      return Boolean(row);
    });
    if (expired) await enqueue(offer.order_id);
    return expired;
  }

  async function acceptOffer(riderId, offerId) {
    const found = await db.one('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
    if (!found || found.rider_id !== riderId) throw notFound('Offer');

    const outcome = await db.tx(async (q) => {
      const order = await q.one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [found.order_id]);
      const offer = await q.one(
        'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE',
        [offerId],
      );
      if (offer.status === 'ACCEPTED') return { order, replay: true };
      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.late)) {
        throw conflict('OFFER_EXPIRED', 'This offer timed out and can no longer be accepted');
      }
      if (offer.status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
        throw conflict('OFFER_UNAVAILABLE', 'This order is no longer available');
      }
      await q('UPDATE riders SET held = held - 1, load = load + 1 WHERE id = $1', [riderId]);
      await q(`UPDATE offers SET status = 'ACCEPTED', resolved_at = clock_timestamp() WHERE id = $1`, [offerId]);
      const updated = await q.one(
        'UPDATE orders SET rider_id = $1, assigned_at = now() WHERE id = $2 AND rider_id IS NULL RETURNING *',
        [riderId, found.order_id],
      );
      return { order: updated };
    });

    if (!outcome.replay) {
      await locations.track(riderId, found.order_id);
      await tracking.statusChanged(found.order_id);
    }
    return outcome.order;
  }

  /** Backstop for lost jobs, crashes and Redis restarts: Postgres is the source of truth. */
  async function sweep() {
    await locations.evictSilent();
    const overdue = await db.query(
      `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() LIMIT 500`,
    );
    for (const { id } of overdue) await expireOffer(id);
    const stranded = await db.query(
      `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
          AND ready_at < now() - make_interval(secs => $1)
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        ORDER BY ready_at LIMIT 500`,
      [config.dispatchRetryMs / 1000],
    );
    for (const { id } of stranded) await enqueue(id, config.dispatchRetryMs);
  }

  async function start() {
    worker = new Worker(
      config.queueName,
      (job) => (job.name === 'expire' ? expireOffer(job.data.offerId) : dispatchOrder(job.data.orderId)),
      { connection: redisFactory(), concurrency: config.workerConcurrency },
    );
    worker.on('error', (err) => log.error({ err: err.message }, 'dispatch worker error'));
    worker.on('failed', (job, err) => log.error({ job: job?.name, err: err.message }, 'dispatch job failed'));
    await worker.waitUntilReady();
    let busy = false;
    sweeper = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await sweep(); } catch (err) { log.error({ err: err.message }, 'sweep failed'); }
      busy = false;
    }, config.sweepMs);
  }

  async function stop() {
    clearInterval(sweeper);
    await worker?.close();
    await queue.close();
  }

  return { enqueue, dispatchOrder, expireOffer, acceptOffer, sweep, start, stop };
}
