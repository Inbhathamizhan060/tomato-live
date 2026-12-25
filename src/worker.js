// Dispatch worker without HTTP, for platforms that run it as its own process (Vercel Daemon).
import { buildApp } from './build-app.js';
import { loadConfig } from './config.js';

const app = await buildApp(loadConfig({ runWorker: true }));
app.log.info('dispatch worker running');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
