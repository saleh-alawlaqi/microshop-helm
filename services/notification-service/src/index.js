const os = require('os');
const { makeLogger } = require('./lib/log');
const { connectDb } = require('./lib/db');
const { connectRedis, EVENTS_STREAM } = require('./lib/redis');
const { HttpError, createApp, finalize, requireUser, listen } = require('./lib/http');

const log = makeLogger('notification-service');
const PORT = Number(process.env.PORT || 3004);
const GROUP = 'notification-service';
const CONSUMER = `${os.hostname()}-${process.pid}`;
const unreadKey = (userId) => `notifications:unread:${userId}`;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS notifications (
     id         SERIAL PRIMARY KEY,
     user_id    INTEGER NOT NULL,
     type       TEXT NOT NULL,
     message    TEXT NOT NULL,
     data       JSONB NOT NULL DEFAULT '{}',
     read       BOOLEAN NOT NULL DEFAULT false,
     event_id   TEXT UNIQUE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, created_at DESC)`,
];

const money = (cents) => `$${(cents / 100).toFixed(2)}`;

/** Maps a domain event to a user notification (or null to ignore it). */
function render(type, p) {
  switch (type) {
    case 'user.registered':
      return { userId: p.userId, message: `Welcome, ${p.name}! Your account is ready.` };
    case 'order.created': {
      const count = p.items.reduce((s, i) => s + i.quantity, 0);
      return { userId: p.userId, message: `Order #${p.orderId} confirmed: ${count} item(s), total ${money(p.totalCents)}.` };
    }
    case 'order.cancelled':
      return { userId: p.userId, message: `Order #${p.orderId} was cancelled. ${money(p.totalCents)} will be refunded.` };
    default:
      return null;
  }
}

const toNotification = (r) => ({ id: r.id, type: r.type, message: r.message, data: r.data, read: r.read, createdAt: r.created_at });

async function main() {
  const db = await connectDb({ url: process.env.DATABASE_URL, migrations: MIGRATIONS, log });
  const redis = await connectRedis({ url: process.env.REDIS_URL, log });
  // Blocking reads need their own connection so they don't stall normal commands.
  const consumer = await connectRedis({ url: process.env.REDIS_URL, log, name: 'consumer' });

  try {
    await redis.xgroup('CREATE', EVENTS_STREAM, GROUP, '0', 'MKSTREAM');
  } catch (err) {
    if (!String(err.message).includes('BUSYGROUP')) throw err;
  }

  async function handle(id, fields) {
    const f = {};
    for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
    const payload = JSON.parse(f.payload || '{}');
    const n = render(f.type, payload);
    if (n) {
      // event_id is UNIQUE, so redelivered events never create duplicate notifications.
      const { rowCount } = await db.query(
        `INSERT INTO notifications (user_id, type, message, data, event_id) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (event_id) DO NOTHING`, [n.userId, f.type, n.message, payload, id]);
      if (rowCount) await redis.del(unreadKey(n.userId));
    }
    await redis.xack(EVENTS_STREAM, GROUP, id);
  }

  let running = true;
  (async function consume() {
    let cursor = '0'; // first drain anything delivered to us but never acked (e.g. after a crash)
    while (running) {
      try {
        const res = await consumer.xreadgroup('GROUP', GROUP, CONSUMER, 'COUNT', 20, 'BLOCK', 2000, 'STREAMS', EVENTS_STREAM, cursor);
        const entries = res?.[0]?.[1] || [];
        if (cursor === '0' && entries.length === 0) cursor = '>';
        for (const [id, fields] of entries) {
          try { await handle(id, fields); } catch (err) { log.error('event handling failed', { id, err: err.message }); }
        }
      } catch (err) {
        if (!running) break;
        log.warn('consumer error, retrying', { err: err.message });
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();

  const app = createApp({
    log,
    health: async () => ({
      db: await db.query('SELECT 1').then(() => 'up', () => 'down'),
      redis: await redis.ping().then(() => 'up', () => 'down'),
      consumer: consumer.status === 'ready' ? 'up' : 'down',
    }),
  });

  app.get('/notifications', requireUser, async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const { rows } = await db.query(
      'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2', [req.user.id, limit]);
    res.json(rows.map(toNotification));
  });

  app.get('/notifications/unread-count', requireUser, async (req, res) => {
    const key = unreadKey(req.user.id);
    const hit = await redis.get(key);
    if (hit !== null) return res.set('x-cache', 'HIT').json({ count: Number(hit) });
    const { rows: [{ count }] } = await db.query(
      'SELECT count(*)::int AS count FROM notifications WHERE user_id = $1 AND NOT read', [req.user.id]);
    await redis.set(key, count, 'EX', 60);
    res.set('x-cache', 'MISS').json({ count });
  });

  app.post('/notifications/read-all', requireUser, async (req, res) => {
    const { rowCount } = await db.query('UPDATE notifications SET read = true WHERE user_id = $1 AND NOT read', [req.user.id]);
    await redis.del(unreadKey(req.user.id));
    res.json({ updated: rowCount });
  });

  app.post('/notifications/:id/read', requireUser, async (req, res) => {
    const { rows: [r] } = await db.query(
      'UPDATE notifications SET read = true WHERE id = $1 AND user_id = $2 RETURNING *', [Number(req.params.id) || 0, req.user.id]);
    if (!r) throw new HttpError(404, 'notification not found');
    await redis.del(unreadKey(req.user.id));
    res.json(toNotification(r));
  });

  finalize(app, log);
  listen(app, {
    port: PORT, log,
    onClose: async () => { running = false; consumer.disconnect(); await db.end(); redis.disconnect(); },
  });
}

main().catch((err) => { log.error('fatal', { err: err.stack }); process.exit(1); });
