import { haversineM } from './locations.js';

const ROAD_FACTOR = 1.3; // straight line -> road distance
const PREP_SECONDS = 15 * 60;
const HANDOVER_SECONDS = 60;
export const channel = (orderId) => `order:${orderId}`;

export function createTracking({ db, redis, subscriber, locations }) {
  const listeners = new Map(); // orderId -> Set<fn>

  subscriber.on('message', (ch, raw) => {
    for (const fn of listeners.get(ch.slice('order:'.length)) ?? []) fn(JSON.parse(raw));
  });

  async function subscribe(orderId, fn) {
    if (!listeners.has(orderId)) {
      listeners.set(orderId, new Set());
      await subscriber.subscribe(channel(orderId));
    }
    listeners.get(orderId).add(fn);
    return async () => {
      const set = listeners.get(orderId);
      set?.delete(fn);
      if (set && set.size === 0) {
        listeners.delete(orderId);
        await subscriber.unsubscribe(channel(orderId)).catch(() => {});
      }
    };
  }

  const publish = (orderId, event) => redis.publish(channel(orderId), JSON.stringify(event));

  const travel = (a, b, speed) => (haversineM(a, b) * ROAD_FACTOR) / speed;

  /** Ordered stops for a rider: every pending pickup first (nearest first), then drops (nearest first). */
  async function route(riderId, from) {
    const rows = await db.query(
      `SELECT o.id, o.status, o.drop_lat, o.drop_lng, r.lat, r.lng
         FROM orders o JOIN users r ON r.id = o.restaurant_id
        WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP')`,
      [riderId],
    );
    const pickups = rows.filter((o) => o.status === 'READY')
      .map((o) => ({ type: 'pickup', order_id: o.id, lat: o.lat, lng: o.lng }));
    const drops = rows.map((o) => ({ type: 'drop', order_id: o.id, lat: o.drop_lat, lng: o.drop_lng }));
    const stops = [];
    let here = from;
    for (const group of [pickups, drops]) {
      while (group.length) {
        if (here) group.sort((a, b) => haversineM(here, a) - haversineM(here, b));
        here = group.shift();
        stops.push(here);
      }
    }
    return stops;
  }

  async function eta(order, riderLoc) {
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) return null;
    const pickup = await db.one('SELECT lat, lng FROM users WHERE id = $1', [order.restaurant_id]);
    const drop = { lat: order.drop_lat, lng: order.drop_lng };

    if (order.rider_id && riderLoc) {
      let here = riderLoc;
      let seconds = 0;
      for (const stop of await route(order.rider_id, riderLoc)) {
        seconds += travel(here, stop, riderLoc.speed) + HANDOVER_SECONDS;
        here = stop;
        if (stop.type === 'drop' && stop.order_id === order.id) return Math.round(seconds);
      }
    }
    // No rider, or rider silent: estimate from preparation time and distance.
    const since = order.accepted_at ?? order.created_at;
    const prepLeft = ['PLACED', 'ACCEPTED'].includes(order.status)
      ? Math.max(120, PREP_SECONDS - (Date.now() - since.getTime()) / 1000)
      : 0;
    const pickupLeg = order.status === 'PICKED_UP' ? 0 : 300;
    return Math.round(prepLeft + pickupLeg + travel(pickup, drop, 5.5));
  }

  async function snapshot(orderId) {
    const order = await db.one('SELECT * FROM orders WHERE id = $1', [orderId]);
    const loc = order.rider_id ? await locations.get(order.rider_id) : null;
    const live = !['DELIVERED', 'CANCELLED'].includes(order.status);
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      rider_location: live && loc ? { lat: loc.lat, lng: loc.lng, at: new Date(loc.ts).toISOString() } : null,
      eta_seconds: await eta(order, loc),
    };
  }

  const statusChanged = async (orderId) => publish(orderId, { type: 'status', ...(await snapshot(orderId)) });

  async function riderMoved(orderIds) {
    for (const id of orderIds) {
      // Skip the database work when nobody is watching this order.
      const [, watchers] = await redis.pubsub('NUMSUB', channel(id));
      if (Number(watchers) > 0) await publish(id, { type: 'location', ...(await snapshot(id)) });
    }
  }

  return { subscribe, publish, snapshot, statusChanged, riderMoved, route, eta };
}
