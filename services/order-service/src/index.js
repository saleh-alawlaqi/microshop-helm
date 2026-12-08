const { makeLogger } = require('./lib/log');
const { connectDb, withTx } = require('./lib/db');
const { connectRedis, cached, publishEvent } = require('./lib/redis');
const { HttpError, createApp, finalize, requireUser, listen } = require('./lib/http');

const log = makeLogger('order-service');
const PORT = Number(process.env.PORT || 3003);
const PRODUCT_URL = process.env.PRODUCT_SERVICE_URL || 'http://localhost:3002';
const userOrdersKey = (userId) => `orders:user:${userId}`;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS orders (
     id          SERIAL PRIMARY KEY,
     user_id     INTEGER NOT NULL,
     status      TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
     total_cents INTEGER NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS orders_user_idx ON orders (user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS order_items (
     id               SERIAL PRIMARY KEY,
     order_id         INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
     product_id       INTEGER NOT NULL,
     name             TEXT NOT NULL,
     unit_price_cents INTEGER NOT NULL,
     quantity         INTEGER NOT NULL CHECK (quantity > 0)
   )`,
];

/** Calls product-service's internal API. Surfaces its 4xx errors to the client as-is. */
async function productCall(path, body, requestId) {
  let res;
  try {
    res = await fetch(`${PRODUCT_URL}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': process.env.INTERNAL_TOKEN,
        'x-internal-caller': 'order-service',
        'x-request-id': requestId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    throw new HttpError(503, 'product service unavailable');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status >= 500 ? 502 : res.status, data.error || 'product service error', data.details);
  return data;
}

async function loadOrders(db, where, params) {
  const { rows: orders } = await db.query(`SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC, id DESC`, params);
  if (!orders.length) return [];
  const { rows: items } = await db.query('SELECT * FROM order_items WHERE order_id = ANY($1) ORDER BY id', [orders.map((o) => o.id)]);
  return orders.map((o) => ({
    id: o.id, userId: o.user_id, status: o.status, totalCents: o.total_cents,
    createdAt: o.created_at, updatedAt: o.updated_at,
    items: items.filter((i) => i.order_id === o.id).map((i) => ({
      productId: i.product_id, name: i.name, unitPriceCents: i.unit_price_cents, quantity: i.quantity,
    })),
  }));
}

async function main() {
  const db = await connectDb({ url: process.env.DATABASE_URL, migrations: MIGRATIONS, log });
  const redis = await connectRedis({ url: process.env.REDIS_URL, log });

  const app = createApp({
    log,
    health: async () => ({
      db: await db.query('SELECT 1').then(() => 'up', () => 'down'),
      redis: await redis.ping().then(() => 'up', () => 'down'),
    }),
  });

  app.post('/orders', requireUser, async (req, res) => {
    const userId = req.user.id;

    // Optional idempotency: retries with the same key return the original order instead of buying twice.
    const idemKey = req.get('idempotency-key');
    const idemRedisKey = idemKey ? `idem:order:${userId}:${idemKey.slice(0, 100)}` : null;
    if (idemRedisKey) {
      const locked = await redis.set(idemRedisKey, 'pending', 'EX', 86400, 'NX');
      if (!locked) {
        const prev = await redis.get(idemRedisKey);
        if (prev === 'pending') throw new HttpError(409, 'an identical request is still being processed');
        return res.status(200).set('idempotent-replay', 'true').json(JSON.parse(prev));
      }
    }

    try {
      // 1) Reserve stock atomically in product-service (validates items, returns authoritative prices).
      const { items } = await productCall('/internal/reserve', { items: req.body?.items }, req.id);

      // 2) Persist the order. If that fails, compensate by releasing the stock (saga-style).
      let order;
      try {
        order = await withTx(db, async (tx) => {
          const total = items.reduce((s, i) => s + i.unitPriceCents * i.quantity, 0);
          const { rows: [o] } = await tx.query(
            'INSERT INTO orders (user_id, total_cents) VALUES ($1,$2) RETURNING *', [userId, total]);
          for (const i of items) {
            await tx.query(
              'INSERT INTO order_items (order_id, product_id, name, unit_price_cents, quantity) VALUES ($1,$2,$3,$4,$5)',
              [o.id, i.productId, i.name, i.unitPriceCents, i.quantity]);
          }
          return o;
        });
      } catch (err) {
        await productCall('/internal/release', { items: items.map(({ productId, quantity }) => ({ productId, quantity })) }, req.id)
          .catch((e) => log.error('stock release failed', { err: e.message }));
        throw err;
      }

      const [full] = await loadOrders(db, 'id = $1', [order.id]);
      await redis.del(userOrdersKey(userId));
      await publishEvent(redis, 'order.created', {
        orderId: full.id, userId, totalCents: full.totalCents,
        items: full.items.map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity })),
      });
      if (idemRedisKey) await redis.set(idemRedisKey, JSON.stringify(full), 'EX', 86400);
      res.status(201).json(full);
    } catch (err) {
      if (idemRedisKey) await redis.del(idemRedisKey);
      throw err;
    }
  });

  app.get('/orders', requireUser, async (req, res) => {
    const { value, hit } = await cached(redis, userOrdersKey(req.user.id), 30,
      () => loadOrders(db, 'user_id = $1', [req.user.id]));
    res.set('x-cache', hit ? 'HIT' : 'MISS').json(value);
  });

  app.get('/orders/:id', requireUser, async (req, res) => {
    const [order] = await loadOrders(db, 'id = $1', [Number(req.params.id) || 0]);
    if (!order || (order.userId !== req.user.id && req.user.role !== 'admin')) throw new HttpError(404, 'order not found');
    res.json(order);
  });

  app.post('/orders/:id/cancel', requireUser, async (req, res) => {
    const id = Number(req.params.id) || 0;
    const cancelled = await withTx(db, async (tx) => {
      const { rows: [o] } = await tx.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
      if (!o || (o.user_id !== req.user.id && req.user.role !== 'admin')) throw new HttpError(404, 'order not found');
      if (o.status === 'cancelled') throw new HttpError(409, 'order already cancelled');
      await tx.query("UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1", [id]);
      return o;
    });
    const [order] = await loadOrders(db, 'id = $1', [id]);
    await productCall('/internal/release', { items: order.items.map(({ productId, quantity }) => ({ productId, quantity })) }, req.id);
    await redis.del(userOrdersKey(cancelled.user_id));
    await publishEvent(redis, 'order.cancelled', { orderId: id, userId: cancelled.user_id, totalCents: order.totalCents });
    res.json(order);
  });

  finalize(app, log);
  listen(app, { port: PORT, log, onClose: async () => { await db.end(); redis.disconnect(); } });
}

main().catch((err) => { log.error('fatal', { err: err.stack }); process.exit(1); });
