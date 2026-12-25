import Fastify from 'fastify';
import { buildApp } from './build-app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const fastify = Fastify({
  logger: config.logger
    ? {
        redact: ['req.headers.authorization'],
        serializers: {
          req: (r) => ({ method: r.method, url: r.url.split('?')[0] }),
        },
      }
    : false,
  trustProxy: 1,
  forceCloseConnections: true,
});

const app = await buildApp(config, fastify);

// Vercel la mattum listen panna koodathu
if (!process.env.VERCEL) {
  await app.listen({ port: config.port, host: '0.0.0.0' });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      await app.close();
      process.exit(0);
    });
  }
}

export default app;