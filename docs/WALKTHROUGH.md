# Walkthrough notes

## 1. How is double assignment prevented?

Four layers, all in Postgres, so it holds with many workers and many instances. The queue is not trusted.

1. **Order row lock.** Creating an offer and accepting it both start with `SELECT ... FOR UPDATE` on the order,
   so they run one at a time per order.
2. **Atomic capacity.** `UPDATE riders SET held = held + 1 WHERE id = $1 AND load + held < capacity`.
   Two orders racing for the last slot: the second waits on the row lock, re-checks the condition and gets no row.
3. **Constraints.** Partial unique indexes allow one PENDING and one ACCEPTED offer per order.
   `CHECK (load + held <= capacity)` rejects over-capacity even if the code has a bug.
4. **Guarded write.** `UPDATE orders SET rider_id = $1 WHERE id = $2 AND rider_id IS NULL`.

Locks are always taken order first, then rider, so these paths cannot deadlock on each other.

*Why not a Redis lock?* It can expire while the holder is still working. The database transaction cannot.

## 2. What if a rider accepts after the timeout?

409 `OFFER_EXPIRED`. Accept compares `expires_at` with the database clock inside the transaction, so it fails
even if the expiry job is late. Whoever locks the order first wins:
- accept first (before the deadline): the offer is ACCEPTED and the expiry job does nothing;
- expiry first: capacity is released, the order is re-queued and the next nearest rider gets it.

Retrying a successful accept returns 200 with the same order.

If the delayed job is lost (crash, Redis restart), a sweep every 2 s expires overdue offers and re-queues
READY orders that have no live offer.

## 3. How do location writes scale?

A ping writes only to Redis: GEOADD, ZADD (last seen), HSET. No Postgres write.
100 riders every 5 s is 20 pings/s; 10,000 riders is 2,000/s, which one Redis normally handles
(not load tested here). Nearest rider is GEOSEARCH. Silent for 60 s: filtered on read, evicted by the sweep.

Next steps if it grew: run stateless API instances behind a load balancer, one GEO key per city (or zone) so
Redis can be sharded, batch pings, and cache order details for tracking fan-out.

## Choices you may be asked to defend

- **Restaurant accepts, payment only unlocks it.** The brief could also mean auto-accept on payment.
- **Offers hold capacity.** Otherwise a rider could be offered more than they can carry.
- **SSE, not WebSocket.** Updates go one way, and EventSource reconnects by itself.
- **Greedy nearest rider**, not global matching: simple and fast, but not optimal in a surge.
