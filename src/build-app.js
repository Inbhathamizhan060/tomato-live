import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Redis from 'ioredis';
import { hashPassword } from './auth.js';
import { createDb } from './db.js';
import { errorBody, errorHandler } from './errors.js';
import { createDispatch } from './modules/dispatch.js';
import { createLocations } from './modules/locations.js';
import { createOrders } from './modules/orders.js';
import { paymentRoutes } from './modules/payments.js';
import { createSupport } from './modules/support.js';
import { createTracking } from './modules/tracking.js';
import { apiRoutes } from './routes.js';

export async function buildApp(config, existingApp) {
  const app = existingApp ?? Fastify({
    logger: config.logger
      ? {
          redact: ['req.headers.authorization'],
          serializers: {
            req: (r) => ({ method: r.method, url: r.url.split('?')[0] }), // never log ?token=
          },
        }
      : false,
    trustProxy: 1,
    forceCloseConnections: true,
  });

  const db = createDb(config.databaseUrl);
  await db.migrate();
  const redisClients = [];
  // BullMQ needs maxRetriesPerRequest: null on its connections.
  const redisFactory = () => {
    const client = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
    client.on('error', (err) => app.log.error({ err: err.message }, 'redis error'));
    redisClients.push(client);
    return client;
  };
  const redis = redisFactory();
  const subscriber = redisFactory();

  const locations = createLocations(redis, config);
  const tracking = createTracking({ db, redis, subscriber, locations });
  const dispatch = createDispatch({ db, redisFactory, locations, tracking, config, log: app.log });
  const orders = createOrders({ db, dispatch, tracking, locations });
  const support = createSupport({ db, tracking, locations, config, log: app.log });

  // Redis may be wiped on restart. Rebuild "which orders is this rider carrying" from Postgres
  // on every (re)connect. Locations refill from pings, lost jobs are recovered by the sweeper.
  const restoreTracking = async () => {
    const rows = await db.query(
      `SELECT id, rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')`);
    for (const o of rows) await locations.track(o.rider_id, o.id);
  };
  redis.on('ready', () => restoreTracking().catch((err) => app.log.error({ err: err.message }, 'restore failed')));
  await restoreTracking();

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((req, reply) => reply.code(404).send(errorBody('NOT_FOUND', 'Route not found')));

  await app.register(jwt, { secret: config.jwtSecret });
  if (config.rateLimit) {
    await app.register(rateLimit, {
      max: config.rateLimitPerMin,
      timeWindow: '1 minute',
      keyGenerator: (req) => req.headers.authorization
        ? createHash('sha256').update(req.headers.authorization).digest('base64') : req.ip,
    });
  }
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', version: '1.0.0', description: 'Order dispatch and live tracking API' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(paymentRoutes({ db, tracking, config }));
  const routes = apiRoutes({ db, config, orders, dispatch, tracking, locations, support });
  await app.register(routes);

  if (config.adminEmail && config.adminPassword) {
    await db.query(
      `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
      [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
    );
  }
  if (config.runWorker) await dispatch.start();

  app.addHook('onClose', async () => {
    await dispatch.stop();
    for (const client of redisClients) client.disconnect();
    await db.close();
  });

  app.decorate('services', { db, redis, dispatch, locations, tracking });
  return app;
}