const path = require('path');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { makeLogger } = require('./lib/log');
const { connectRedis } = require('./lib/redis');

const log = makeLogger('gateway');
const PORT = Number(process.env.PORT || 8080);
const JWT_SECRET = process.env.JWT_SECRET;
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN;
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE || 300);

// /api/<resource>/... -> <service>/<resource>/...
const ROUTES = {
  users: process.env.USER_SERVICE_URL || 'http://localhost:3001',
  products: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3002',
  orders: process.env.ORDER_SERVICE_URL || 'http://localhost:3003',
  notifications: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3004',
};

// Everything else under /api needs a valid token.
const PUBLIC = [
  ['POST', /^\/users\/(register|login)$/],
  ['GET', /^\/products(\/\d+)?$/],
];

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length']);

async function main() {
  if (!JWT_SECRET || !INTERNAL_TOKEN) throw new Error('JWT_SECRET and INTERNAL_TOKEN are required');
  const redis = await connectRedis({ url: process.env.REDIS_URL, log });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    req.id = req.get('x-request-id') || crypto.randomUUID();
    res.set('x-request-id', req.id);
    next();
  });

  app.get('/health', async (req, res) => {
    const redisUp = await redis.ping().then(() => 'up', () => 'down');
    res.status(redisUp === 'up' ? 200 : 503).json({ status: redisUp === 'up' ? 'ok' : 'degraded', redis: redisUp });
  });

  // Aggregated health of the whole system (used by the frontend status bar and the tests).
  app.get('/api/health', async (req, res) => {
    const services = {};
    await Promise.all(Object.entries(ROUTES).map(async ([name, url]) => {
      try {
        const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
        const { status: _ignored, ...checks } = await r.json();
        services[name] = { ...checks, status: r.ok ? 'up' : 'degraded' };
      } catch {
        services[name] = { status: 'down' };
      }
    }));
    services.gateway = { status: 'up', redis: await redis.ping().then(() => 'up', () => 'down') };
    const ok = Object.values(services).every((s) => s.status === 'up');
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', services });
  });

  // Redis-backed fixed-window rate limit, shared across gateway replicas.
  app.use('/api', async (req, res, next) => {
    try {
      const key = `ratelimit:${req.ip}:${Math.floor(Date.now() / 60000)}`;
      const [[, count]] = await redis.multi().incr(key).expire(key, 61).exec();
      res.set('x-ratelimit-limit', String(RATE_LIMIT));
      res.set('x-ratelimit-remaining', String(Math.max(0, RATE_LIMIT - count)));
      if (count > RATE_LIMIT) return res.status(429).json({ error: 'rate limit exceeded' });
    } catch (err) {
      log.warn('rate limiter unavailable', { err: err.message }); // fail open
    }
    next();
  });

  app.use('/api', async (req, res) => {
    const [, resource] = req.path.split('/');
    const target = ROUTES[resource];
    if (!target) return res.status(404).json({ error: 'unknown API route' });

    // Reject path tricks (/api/products/../internal/...) that could reach internal routes.
    let decoded;
    try { decoded = decodeURIComponent(req.path); } catch { return res.status(400).json({ error: 'bad path' }); }
    if (decoded.split('/').some((seg) => seg === '..' || seg === '.') || decoded.includes('\\')) {
      return res.status(400).json({ error: 'bad path' });
    }

    // Authenticate.
    let claims = null;
    const auth = req.get('authorization') || '';
    if (auth.startsWith('Bearer ')) {
      try {
        claims = jwt.verify(auth.slice(7), JWT_SECRET);
        if (claims.jti && (await redis.exists(`revoked:${claims.jti}`))) claims = null;
      } catch { claims = null; }
    }
    const isPublic = PUBLIC.some(([m, re]) => m === req.method && re.test(req.path));
    if (!claims && !isPublic) return res.status(401).json({ error: 'authentication required' });

    // Forward headers. Identity/internal headers from the outside world are dropped and re-set by us.
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (HOP_BY_HOP.has(key) || key.startsWith('x-user-') || key.startsWith('x-internal-') || key.startsWith('x-token-')) continue;
      headers[key] = v;
    }
    headers['x-internal-token'] = INTERNAL_TOKEN;
    headers['x-request-id'] = req.id;
    headers['x-forwarded-for'] = req.ip;
    if (claims) {
      headers['x-user-id'] = claims.sub;
      headers['x-user-email'] = claims.email;
      headers['x-user-role'] = claims.role;
      if (claims.jti) headers['x-token-jti'] = claims.jti;
      if (claims.exp) headers['x-token-exp'] = String(claims.exp);
    }

    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const started = Date.now();
    try {
      const upstream = await fetch(`${target}${req.url}`, {
        method: req.method,
        headers,
        body: hasBody ? req : undefined,
        duplex: hasBody ? 'half' : undefined,
        signal: AbortSignal.timeout(10000),
      });
      res.status(upstream.status);
      upstream.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k) && k !== 'content-encoding') res.set(k, v); });
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.end(buf);
      log.info('proxy', { id: req.id, method: req.method, path: req.originalUrl, to: resource, status: upstream.status, ms: Date.now() - started });
    } catch (err) {
      log.error('upstream error', { id: req.id, to: resource, err: err.message });
      res.status(err.name === 'TimeoutError' ? 504 : 502).json({ error: `${resource} service unavailable` });
    }
  });

  // Frontend (single page app).
  const frontendDir = process.env.FRONTEND_DIR || path.resolve(__dirname, '../../../frontend');
  app.use(express.static(frontendDir, { index: 'index.html', maxAge: '5m' }));
  app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(frontendDir, 'index.html')));

  const server = app.listen(PORT, () => log.info('listening', { port: PORT, frontendDir }));
  const shutdown = () => { server.close(); redis.disconnect(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => { log.error('fatal', { err: err.stack }); process.exit(1); });
