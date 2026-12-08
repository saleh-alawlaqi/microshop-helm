const crypto = require('crypto');
const express = require('express');

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * Builds an Express app with the conventions every service shares:
 * JSON body, request id, access log, /health (public), and internal-token
 * protection for everything else (only the gateway and sibling services hold the token).
 */
function createApp({ log, health }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  app.use((req, res, next) => {
    req.id = req.get('x-request-id') || crypto.randomUUID();
    res.set('x-request-id', req.id);
    const start = Date.now();
    res.on('finish', () => {
      if (req.path === '/health') return;
      log.info('request', { id: req.id, method: req.method, path: req.originalUrl, status: res.statusCode, ms: Date.now() - start });
    });
    next();
  });

  app.get('/health', async (req, res) => {
    const checks = await health();
    const ok = Object.values(checks).every((v) => v === 'up');
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', ...checks });
  });

  app.use((req, res, next) => {
    const token = process.env.INTERNAL_TOKEN;
    if (!token || req.get('x-internal-token') !== token) {
      return next(new HttpError(401, 'requests must come through the gateway'));
    }
    next();
  });

  return app;
}

/** Final middlewares: 404 + error handler. Call after registering routes. */
function finalize(app, log) {
  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') err = new HttpError(400, 'invalid JSON body');
    const status = err.status || 500;
    const expected = err instanceof HttpError; // deliberate errors are safe to show; crashes are not
    if (!expected) log.error('unhandled error', { id: req.id, err: err.stack || err.message });
    res.status(status).json({ error: expected || status < 500 ? err.message : 'internal error', details: err.details });
  });
}

/** The gateway verifies the JWT and forwards the identity in these headers. */
function currentUser(req) {
  const id = req.get('x-user-id');
  if (!id) return null;
  return {
    id: Number(id),
    email: req.get('x-user-email'),
    role: req.get('x-user-role') || 'customer',
    jti: req.get('x-token-jti'),
    exp: Number(req.get('x-token-exp')) || null,
  };
}

const requireUser = (req, res, next) => {
  req.user = currentUser(req);
  if (!req.user) return next(new HttpError(401, 'authentication required'));
  next();
};

const requireAdmin = (req, res, next) => {
  req.user = currentUser(req);
  if (!req.user) return next(new HttpError(401, 'authentication required'));
  if (req.user.role !== 'admin') return next(new HttpError(403, 'admin only'));
  next();
};

/** Service-to-service routes: the gateway strips this header from public traffic. */
const requireServiceCaller = (req, res, next) => {
  if (!req.get('x-internal-caller')) return next(new HttpError(403, 'internal route'));
  next();
};

/** Starts listening and wires graceful shutdown. */
function listen(app, { port, log, onClose = async () => {} }) {
  const server = app.listen(port, () => log.info('listening', { port }));
  const shutdown = async (signal) => {
    log.info('shutting down', { signal });
    server.close();
    try { await onClose(); } catch (err) { log.error('shutdown error', { err: err.message }); }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

module.exports = { HttpError, createApp, finalize, currentUser, requireUser, requireAdmin, requireServiceCaller, listen };
