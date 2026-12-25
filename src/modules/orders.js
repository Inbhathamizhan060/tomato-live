import { createHash } from 'node:crypto';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

// from -> to -> roles that may perform it
export const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

const STAMP = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export const toOrderJson = (o) => ({
  id: o.id,
  status: o.status,
  total: o.total,
  payment_status: o.payment_status,
  customer_id: o.customer_id,
  restaurant_id: o.restaurant_id,
  rider_id: o.rider_id,
  items: o.items,
  drop_location: { lat: o.drop_lat, lng: o.drop_lng },
  cancel_reason: o.cancel_reason,
  created_at: o.created_at,
  ready_at: o.ready_at,
  assigned_at: o.assigned_at,
  picked_up_at: o.picked_up_at,
  delivered_at: o.delivered_at,
});

const stable = (v) =>
  Array.isArray(v) ? `[${v.map(stable).join()}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join()}}`
      : JSON.stringify(v);

export const owns = (order, user) =>
  user.role === 'admin' ||
  (user.role === 'customer' && order.customer_id === user.sub) ||
  (user.role === 'restaurant' && order.restaurant_id === user.sub) ||
  (user.role === 'rider' && order.rider_id === user.sub);

export function createOrders({ db, dispatch, tracking, locations }) {
  async function create(customerId, key, body) {
    const requestHash = createHash('sha256').update(stable(body)).digest('hex');
    const restaurantId = body.restaurant_id ?? body.restaurantId;
    if (!restaurantId) throw badRequest('restaurant_id is required');

    const existing = () =>
      db.one('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    const replay = (order) => {
      if (order.request_hash !== requestHash) {
        throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request body');
      }
      return { order, replayed: true };
    };
    const prior = await existing();
    if (prior) return replay(prior);

    const restaurant = await db.one(`SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`, [restaurantId]);
    if (!restaurant) throw notFound('Restaurant');
    const customer = await db.one('SELECT lat, lng FROM users WHERE id = $1', [customerId]);
    if (!customer) throw notFound('Customer');

    const items = (body.items ?? [{ name: 'item', quantity: 1 }]).map((i) => ({
      name: i.name ?? 'item',
      quantity: i.quantity ?? i.qty ?? 1,
      price: i.price ?? 100,
    }));
    const total = Math.round(items.reduce((sum, i) => sum + i.price * i.quantity, 0) * 100) / 100;
    const drop = body.drop_location ?? body.drop ??
      (customer.lat != null ? customer : { lat: restaurant.lat, lng: restaurant.lng });

    // The unique (customer_id, idempotency_key) constraint settles concurrent duplicates.
    const order = await db.one(
      `INSERT INTO orders (customer_id, restaurant_id, total, items, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, restaurantId, total, JSON.stringify(items), drop.lat, drop.lng, key, requestHash],
    );
    return order ? { order, replayed: false } : replay(await existing());
  }

  async function get(orderId, user) {
    const order = await db.one('SELECT * FROM orders WHERE id = $1', [orderId]);
    if (!order) throw notFound('Order');
    if (!owns(order, user)) throw forbidden();
    return order;
  }

  async function transition(orderId, user, to, reason) {
    const { order, riderId } = await db.tx(async (q) => {
      const current = await q.one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!current) throw notFound('Order');
      if (!owns(current, user)) throw forbidden();
      const roles = TRANSITIONS[current.status][to];
      if (!roles) throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${current.status} to ${to}`);
      if (!roles.includes(user.role)) throw forbidden(`A ${user.role} cannot set ${to} from ${current.status}`);
      if (to === 'ACCEPTED' && current.payment_status !== 'PAID') {
        throw conflict('PAYMENT_REQUIRED', 'Payment has not succeeded yet');
      }
      if (to === 'PICKED_UP' && !current.rider_id) throw conflict('NO_RIDER', 'No rider is assigned yet');

      if (to === 'CANCELLED') {
        const offers = await q(
          `UPDATE offers SET status = 'CANCELLED', resolved_at = clock_timestamp()
            WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`,
          [orderId],
        );
        for (const o of offers) await q('UPDATE riders SET held = held - 1 WHERE id = $1', [o.rider_id]);
      }
      const finished = to === 'DELIVERED' || to === 'CANCELLED';
      if (finished && current.rider_id) await q('UPDATE riders SET load = load - 1 WHERE id = $1', [current.rider_id]);

      const updated = await q.one(
        `UPDATE orders SET status = $2, ${STAMP[to]} = now(),
                cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN $3 ELSE cancel_reason END,
                payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID'
                                      THEN 'REFUND_PENDING' ELSE payment_status END
          WHERE id = $1 RETURNING *`,
        [orderId, to, reason ?? null],
      );
      return { order: updated, riderId: finished ? current.rider_id : null };
    });

    // Side effects only after commit.
    if (riderId) await locations.untrack(riderId, orderId);
    if (to === 'READY') await dispatch.enqueue(orderId);
    await tracking.statusChanged(orderId);
    return order;
  }

  return { create, get, transition };
}
