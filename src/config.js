const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' ? v : fallback;
};
const bool = (name, fallback = false) =>
  process.env[name] === undefined ? fallback : ['1', 'true', 'yes'].includes(process.env[name].toLowerCase());

export function loadConfig(overrides = {}) {
  const production = process.env.NODE_ENV === 'production';
  const config = {
    port: num('PORT', 3000),
    databaseUrl: process.env.DATABASE_URL || 'postgres://postgres@localhost:5432/tomato',
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
    jwtSecret: process.env.JWT_SECRET || (production ? '' : 'dev-only-secret'),
    webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || (production ? '' : 'whsec_aiopen_r2_test'),
    webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
    enableEval: bool('ENABLE_EVAL'),
    adminEmail: process.env.ADMIN_EMAIL,
    adminPassword: process.env.ADMIN_PASSWORD,

    offerTimeoutMs: num('OFFER_TIMEOUT_MS', 30_000),
    reofferAfterMs: num('REOFFER_AFTER_MS', 60_000),
    dispatchRadiusM: num('DISPATCH_RADIUS_M', 5000),
    dispatchRetryMs: num('DISPATCH_RETRY_MS', 3000),
    riderSilenceMs: num('RIDER_SILENCE_MS', 60_000),
    sweepMs: num('SWEEP_MS', 2000),
    runWorker: bool('RUN_WORKER', !process.env.VERCEL),
    workerConcurrency: num('WORKER_CONCURRENCY', 20),
    queueName: process.env.QUEUE_NAME || 'dispatch',

    batching: bool('ENABLE_BATCHING', true),
    batchDropKm: num('BATCH_DROP_KM', 2),
    batchDetourM: num('BATCH_DETOUR_M', 1000),
    rateLimit: bool('ENABLE_RATE_LIMIT', true),
    rateLimitPerMin: num('RATE_LIMIT_PER_MIN', 1200),

    llmBaseUrl: process.env.LLM_BASE_URL,
    llmApiKey: process.env.LLM_API_KEY,
    llmModel: process.env.LLM_MODEL,
    logger: bool('LOG', true),
    ...overrides,
  };
  if (!config.jwtSecret) throw new Error('JWT_SECRET is required');
  if (!config.webhookSecret) throw new Error('PAYMENT_WEBHOOK_SECRET is required');
  return config;
}
