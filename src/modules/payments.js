import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError, badRequest, conflict, errorBody, notFound } from '../errors.js';

export const sign = (secret, rawBody, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex')}`;

export function verifySignature(header, rawBody, secret, toleranceSec) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header ?? '');
  if (!match) return 'Missing or malformed X-Signature header';
  const [, t, v1] = match;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(v1, 'hex'))) return 'Signature does not match';
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return 'Signature timestamp is outside the allowed window';
  return null;
}

export function paymentRoutes({ db, tracking, config }) {
  return async (app) => {
    // Scoped to this plugin: keep the exact bytes, because the signature covers them.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => done(null, body));

    app.post('/api/payments/webhook', {
      schema: {
        tags: ['payments'],
        summary: 'Signed payment webhook. X-Signature: t=<unix>,v1=<hex hmac-sha256 of "t.rawBody">',
      },
    }, async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const problem = verifySignature(req.headers['x-signature'], raw, config.webhookSecret, config.webhookToleranceSec);
      if (problem) return reply.code(401).send(errorBody('INVALID_SIGNATURE', problem));

      let event;
      try { event = JSON.parse(raw.toString('utf8')); } catch { throw badRequest('Body is not valid JSON'); }
      const { id, type, data } = event ?? {};
      if (typeof id !== 'string' || !id || typeof type !== 'string') throw badRequest('id and type are required');
      if (type !== 'payment.succeeded') return { received: true, ignored: true };
      if (!/^[0-9a-f-]{36}$/i.test(data?.order_id ?? '') || typeof data.amount !== 'number') {
        throw badRequest('data.order_id (uuid) and data.amount (number) are required');
      }
      const bodyHash = createHash('sha256').update(raw).digest('hex');

      // Event record and order update commit together, so a failure leaves the event retryable.
      const result = await db.tx(async (q) => {
        const order = await q.one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [data.order_id]);
        if (!order) throw notFound('Order');
        const inserted = await q.one(
          `INSERT INTO payment_events (id, order_id, body_hash) VALUES ($1,$2,$3)
           ON CONFLICT (id) DO NOTHING RETURNING id`,
          [id, order.id, bodyHash],
        );
        if (!inserted) {
          const seen = await q.one('SELECT body_hash FROM payment_events WHERE id = $1', [id]);
          if (seen.body_hash !== bodyHash) throw conflict('EVENT_ID_REUSED', 'Event id reused with a different payload');
          return { duplicate: true };
        }
        if (Math.round(data.amount * 100) !== Math.round(order.total * 100)) {
          throw new ApiError(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
        }
        if (order.payment_status !== 'PENDING') return { duplicate: true };
        await q(
          `UPDATE orders SET paid_at = now(),
                  payment_status = CASE WHEN status = 'CANCELLED' THEN 'REFUND_PENDING' ELSE 'PAID' END
            WHERE id = $1`,
          [order.id],
        );
        return { duplicate: false };
      });

      if (!result.duplicate) await tracking.statusChanged(data.order_id);
      return { received: true, ...result };
    });
  };
}
