// Rider locations live only in Redis: a GEO set for nearest-rider queries,
// a last-seen sorted set for offline detection and a small hash per rider.
const GEO = 'riders:geo';
const SEEN = 'riders:lastseen';
const hash = (id) => `rider:${id}`;
const activeKey = (id) => `rider:${id}:orders`;

export function haversineM(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

export function createLocations(redis, config) {
  async function ping(riderId, { lat, lng }) {
    const now = Date.now();
    const prev = await redis.hgetall(hash(riderId));
    let speed = Number(prev.speed) || 5.5; // metres per second, about 20 km/h
    const dt = (now - Number(prev.ts)) / 1000;
    if (dt >= 1 && dt < 60) {
      const observed = haversineM({ lat: +prev.lat, lng: +prev.lng }, { lat, lng }) / dt;
      // Smoothed and clamped so one GPS jump cannot wreck the ETA.
      speed = Math.min(11, Math.max(2.8, 0.7 * speed + 0.3 * observed));
    }
    const res = await redis
      .multi()
      .geoadd(GEO, lng, lat, riderId)
      .zadd(SEEN, now, riderId)
      .hset(hash(riderId), { lat, lng, ts: now, speed })
      .expire(hash(riderId), 3600)
      .smembers(activeKey(riderId))
      .exec();
    return { lat, lng, speed, ts: now, activeOrders: res[4][1] };
  }

  async function get(riderId) {
    const [h, seen] = await Promise.all([redis.hgetall(hash(riderId)), redis.zscore(SEEN, riderId)]);
    if (!h.ts || !seen || Date.now() - Number(seen) > config.riderSilenceMs) return null;
    return { lat: +h.lat, lng: +h.lng, speed: +h.speed, ts: +h.ts };
  }

  async function nearby({ lat, lng }, radiusM, count = 200) {
    const found = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST');
    if (!found.length) return [];
    const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
    const cutoff = Date.now() - config.riderSilenceMs;
    return found
      .filter((_, i) => Number(seen[i]) >= cutoff)
      .map(([id, dist]) => ({ id, distanceM: Number(dist) }));
  }

  /** Remove silent riders from the GEO set. Reads already filter them; this keeps the set small. */
  async function evictSilent() {
    const stale = await redis.zrangebyscore(SEEN, 0, `(${Date.now() - config.riderSilenceMs}`, 'LIMIT', 0, 1000);
    if (!stale.length) return 0;
    // Atomic check-and-remove so a ping arriving right now is not evicted.
    return redis.eval(
      `local n = 0
       for i = 2, #ARGV do
         local s = redis.call('ZSCORE', KEYS[1], ARGV[i])
         if s and tonumber(s) < tonumber(ARGV[1]) then
           redis.call('ZREM', KEYS[1], ARGV[i]); redis.call('ZREM', KEYS[2], ARGV[i]); n = n + 1
         end
       end
       return n`,
      2, SEEN, GEO, Date.now() - config.riderSilenceMs, ...stale,
    );
  }

  const track = (riderId, orderId) => redis.sadd(activeKey(riderId), orderId);
  const untrack = (riderId, orderId) => redis.srem(activeKey(riderId), orderId);

  return { ping, get, nearby, evictSilent, track, untrack };
}
