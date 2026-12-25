import { randomUUID } from 'node:crypto';
import { bearer, hashPassword, latLng, point, requireRole, signToken, uuidParam, verifyPassword } from './auth.js';
import { ApiError, badRequest, conflict, forbidden } from './errors.js';
import { STATUSES, owns, toOrderJson } from './modules/orders.js';

export function apiRoutes({ db, config, orders, dispatch, tracking, locations, support }) {
  return async (app) => {
    const doc = (tag, summary, extra = {}) => ({ tags: [tag], summary, security: bearer, ...extra });
    const limit = (max) => ({ rateLimit: { max, timeWindow: '1 minute' } });
    const ownRider = async (req) => {
      if (req.user.sub !== req.params.id) throw forbidden('Riders can only act for themselves');
    };

    async function insertUser(q, { role, name, email = null, passwordHash = null, lat = null, lng = null, capacity = 2 }) {
      const user = await q.one(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, role, name`,
        [role, name, email, passwordHash, lat, lng],
      );
      if (role === 'rider') await q('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [user.id, capacity]);
      return user;
    }

    app.post('/api/auth/register', {
      config: limit(30),
      schema: {
        tags: ['auth'],
        summary: 'Register a customer, restaurant or rider',
        body: {
          type: 'object',
          required: ['role', 'name', 'email', 'password'],
          properties: {
            role: { enum: ['customer', 'restaurant', 'rider'] },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            email: { type: 'string', format: 'email', maxLength: 200 },
            password: { type: 'string', minLength: 8, maxLength: 200 },
            location: point,
            capacity: { type: 'integer', minimum: 1, maximum: 5 },
          },
        },
      },
    }, async (req, reply) => {
      const b = req.body;
      if (b.role === 'restaurant' && !b.location) throw badRequest('Restaurants need a location');
      const passwordHash = await hashPassword(b.password);
      try {
        const user = await db.tx((q) =>
          insertUser(q, { ...b, email: b.email.toLowerCase(), passwordHash, ...b.location }));
        return reply.code(201).send({ user, token: signToken(app, user) });
      } catch (err) {
        if (err.code === '23505') throw conflict('EMAIL_TAKEN', 'That email is already registered');
        throw err;
      }
    });

    app.post('/api/auth/login', {
      config: limit(30),
      schema: {
        tags: ['auth'],
        summary: 'Get a JWT',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: { email: { type: 'string' }, password: { type: 'string', maxLength: 200 } },
        },
      },
    }, async (req) => {
      const user = await db.one('SELECT * FROM users WHERE email = $1', [req.body.email.toLowerCase()]);
      if (!user?.password_hash || !(await verifyPassword(req.body.password, user.password_hash))) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
      }
      return { token: signToken(app, user), user: { id: user.id, role: user.role, name: user.name } };
    });

    app.post('/api/orders', {
      preHandler: requireRole('customer'),
      schema: doc('orders', 'Create an order (idempotent)', {
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } },
        },
        body: {
          type: 'object',
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            restaurantId: { type: 'string', format: 'uuid' },
            items: {
              type: 'array', minItems: 1, maxItems: 50,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', maxLength: 100 },
                  quantity: { type: 'integer', minimum: 1, maximum: 100 },
                  qty: { type: 'integer', minimum: 1, maximum: 100 },
                  price: { type: 'number', minimum: 0, maximum: 100000 },
                },
              },
            },
            drop_location: point,
            drop: point,
          },
        },
      }),
    }, async (req, reply) => {
      const { order, replayed } = await orders.create(req.user.sub, req.headers['idempotency-key'], req.body);
      if (replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.code(replayed ? 200 : 201).send(toOrderJson(order));
    });

    app.get('/api/orders/:id', {
      preHandler: requireRole(),
      schema: doc('orders', 'Get an order', { params: uuidParam('id') }),
    }, async (req) => toOrderJson(await orders.get(req.params.id, req.user)));

    app.post('/api/orders/:id/status', {
      preHandler: requireRole(),
      schema: doc('orders', 'Move an order through the state machine', {
        params: uuidParam('id'),
        body: {
          type: 'object',
          required: ['status'],
          properties: { status: { enum: STATUSES }, reason: { type: 'string', maxLength: 300 } },
        },
      }),
    }, async (req) =>
      toOrderJson(await orders.transition(req.params.id, req.user, req.body.status, req.body.reason)));

    app.get('/api/orders/:id/track', {
      // EventSource cannot set headers, so this one route also accepts ?token=
      preHandler: [
        async (req) => {
          if (!req.headers.authorization && req.query.token) req.headers.authorization = `Bearer ${req.query.token}`;
        },
        requireRole(),
      ],
      schema: doc('tracking', 'Server-Sent Events: snapshot, status and location events with eta_seconds', {
        params: uuidParam('id'),
        querystring: { type: 'object', properties: { token: { type: 'string' } } },
      }),
    }, async (req, reply) => {
      const order = await orders.get(req.params.id, req.user);
      if (!owns(order, req.user)) throw forbidden();

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

      // Subscribe first and buffer, so nothing is lost while the snapshot is read.
      let buffer = [];
      let unsubscribe;
      let heartbeat;
      let closed = false;
      const close = () => {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe?.();
      };
      res.on('close', close);
      try {
        unsubscribe = await tracking.subscribe(order.id, (e) => (buffer ? buffer.push(e) : send(e)));
        if (closed) return unsubscribe();
        send({ type: 'snapshot', ...(await tracking.snapshot(order.id)) });
        buffer.forEach(send);
        buffer = null;
        heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
      } catch (err) {
        req.log.error(err);
        close();
        res.end();
      }
    });

    app.post('/api/riders/:id/location', {
      preHandler: [requireRole('rider'), ownRider],
      config: limit(120),
      schema: doc('riders', 'Location ping (every 5 seconds)', {
        params: uuidParam('id'),
        body: { type: 'object', required: ['lat', 'lng'], properties: latLng },
      }),
    }, async (req) => {
      const loc = await locations.ping(req.params.id, req.body);
      if (loc.activeOrders.length) {
        const fanout = tracking.riderMoved(loc.activeOrders).catch((err) => req.log.error(err));
        // A serverless instance can be frozen after the response, so finish first there.
        // Elsewhere the rider does not wait.
        if (process.env.VERCEL) await fanout;
      }
      return { ok: true };
    });

    app.get('/api/riders/:id/offers', {
      preHandler: [requireRole('rider'), ownRider],
      schema: doc('riders', 'Live offers for this rider', { params: uuidParam('id') }),
    }, async (req) => ({
      offers: await db.query(
        `SELECT id AS offer_id, order_id, expires_at FROM offers
          WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
        [req.params.id],
      ),
    }));

    app.post('/api/riders/:id/offers/:offerId/accept', {
      preHandler: [requireRole('rider'), ownRider],
      schema: doc('riders', 'Accept an offer within 30 seconds', { params: uuidParam('id', 'offerId') }),
    }, async (req) => toOrderJson(await dispatch.acceptOffer(req.params.id, req.params.offerId)));

    app.get('/api/riders/:id/route', {
      preHandler: [requireRole('rider'), ownRider],
      schema: doc('riders', 'Ordered pickup and drop stops, including batched orders', { params: uuidParam('id') }),
    }, async (req) => ({ stops: await tracking.route(req.params.id, await locations.get(req.params.id)) }));

    app.post('/api/support/ask', {
      preHandler: requireRole('customer'),
      config: limit(20),
      schema: doc('support', 'Ask "where is my order?" or "why is it late?"', {
        body: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string', minLength: 1, maxLength: 500 },
            order_id: { type: 'string', format: 'uuid' },
          },
        },
      }),
    }, async (req) => support.ask(req.user.sub, req.body));

    app.get('/api/ops/delays', {
      preHandler: requireRole('admin'),
      schema: doc('ops', 'Delayed live orders, classified by reason'),
    }, async () => support.delays());

    app.get('/health', { schema: { tags: ['ops'] } }, async () => {
      await db.query('SELECT 1');
      return { ok: true };
    });

    if (config.enableEval) {
      const count = { type: 'integer', minimum: 0, maximum: 500 };
      app.post('/api/eval/actors', {
        config: { rateLimit: false },
        schema: {
          tags: ['eval'],
          summary: 'Test hook (ENABLE_EVAL=true only)',
          body: {
            type: 'object',
            required: ['near'],
            properties: {
              riders: count, restaurants: count, customers: count, near: point,
              rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
            },
          },
        },
      }, async (req) => {
        const { riders = 0, restaurants = 0, customers = 0, near, rider_capacity: capacity = 2 } = req.body;
        const jitter = () => ({
          lat: near.lat + (Math.random() - 0.5) * 0.004,
          lng: near.lng + (Math.random() - 0.5) * 0.004,
        });
        return db.tx(async (q) => {
          const make = async (role, n) => {
            const out = [];
            for (let i = 0; i < n; i++) {
              const where = role === 'rider' ? {} : jitter();
              const user = await insertUser(q, { role, name: `eval-${role}-${randomUUID().slice(0, 8)}`, capacity, ...where });
              out.push({ id: user.id, token: signToken(app, user), ...(role === 'rider' && { capacity }) });
            }
            return out;
          };
          return {
            riders: await make('rider', riders),
            restaurants: await make('restaurant', restaurants),
            customers: await make('customer', customers),
          };
        });
      });
    }

  };
}
