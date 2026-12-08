const { makeLogger } = require('./lib/log');
const { connectDb, withTx } = require('./lib/db');
const { connectRedis, cached, publishEvent } = require('./lib/redis');
const { HttpError, createApp, finalize, requireAdmin, requireServiceCaller, listen } = require('./lib/http');

const log = makeLogger('product-service');
const PORT = Number(process.env.PORT || 3002);
const CACHE_TTL = Number(process.env.PRODUCT_CACHE_TTL || 60);
const LIST_KEY = 'products:all';
const itemKey = (id) => `products:${id}`;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS products (
     id          SERIAL PRIMARY KEY,
     name        TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
     stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

const SEED = [
  ['Mechanical Keyboard', 'Hot-swappable, brown switches', 8900, 25],
  ['Wireless Mouse', 'Ergonomic, 2.4GHz + Bluetooth', 3500, 40],
  ['27" Monitor', '1440p IPS, 144Hz', 27900, 10],
  ['USB-C Hub', '7-in-1 with HDMI and PD', 4500, 30],
  ['Noise-cancelling Headphones', 'Over-ear, 30h battery', 19900, 15],
  ['Laptop Stand', 'Aluminium, adjustable height', 2900, 50],
];

const toProduct = (r) => ({
  id: r.id, name: r.name, description: r.description,
  priceCents: r.price_cents, stock: r.stock,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

function parseProduct(body, { partial = false } = {}) {
  const out = {};
  const errors = {};
  const has = (k) => body && body[k] !== undefined;
  if (!partial || has('name')) {
    const name = String(body?.name ?? '').trim();
    if (name.length < 2 || name.length > 120) errors.name = 'name must be 2-120 characters';
    out.name = name;
  }
  if (has('description')) out.description = String(body.description).slice(0, 1000);
  if (!partial || has('priceCents')) {
    if (!Number.isInteger(body?.priceCents) || body.priceCents < 0) errors.priceCents = 'priceCents must be a non-negative integer';
    out.price_cents = body?.priceCents;
  }
  if (!partial || has('stock')) {
    const stock = body?.stock ?? 0;
    if (!Number.isInteger(stock) || stock < 0) errors.stock = 'stock must be a non-negative integer';
    out.stock = stock;
  }
  if (Object.keys(errors).length) throw new HttpError(400, 'validation failed', errors);
  return out;
}

function parseItems(body) {
  const items = body?.items;
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'items must be a non-empty array');
  const merged = new Map();
  for (const it of items) {
    if (!Number.isInteger(it?.productId) || !Number.isInteger(it?.quantity) || it.quantity < 1) {
      throw new HttpError(400, 'each item needs integer productId and quantity >= 1');
    }
    merged.set(it.productId, (merged.get(it.productId) || 0) + it.quantity);
  }
  // Sorted by id so concurrent reservations lock rows in the same order (no deadlocks).
  return [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([productId, quantity]) => ({ productId, quantity }));
}

async function main() {
  const db = await connectDb({ url: process.env.DATABASE_URL, migrations: MIGRATIONS, log });
  const redis = await connectRedis({ url: process.env.REDIS_URL, log });

  const { rows: [{ count }] } = await db.query('SELECT count(*)::int AS count FROM products');
  if (count === 0) {
    for (const p of SEED) await db.query('INSERT INTO products (name, description, price_cents, stock) VALUES ($1,$2,$3,$4)', p);
    log.info('seeded products', { count: SEED.length });
  }

  const invalidate = (ids) => redis.del(LIST_KEY, ...ids.map(itemKey)).catch(() => {});

  const app = createApp({
    log,
    health: async () => ({
      db: await db.query('SELECT 1').then(() => 'up', () => 'down'),
      redis: await redis.ping().then(() => 'up', () => 'down'),
    }),
  });

  // ---- Public catalogue (cache-aside on Redis) ----
  app.get('/products', async (req, res) => {
    const { value, hit } = await cached(redis, LIST_KEY, CACHE_TTL, async () =>
      (await db.query('SELECT * FROM products ORDER BY id')).rows.map(toProduct));
    res.set('x-cache', hit ? 'HIT' : 'MISS').json(value);
  });

  app.get('/products/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'invalid id');
    const { value, hit } = await cached(redis, itemKey(id), CACHE_TTL, async () => {
      const { rows: [r] } = await db.query('SELECT * FROM products WHERE id = $1', [id]);
      return r ? toProduct(r) : null;
    });
    if (!value) throw new HttpError(404, 'product not found');
    res.set('x-cache', hit ? 'HIT' : 'MISS').json(value);
  });

  // ---- Admin management ----
  app.post('/products', requireAdmin, async (req, res) => {
    const p = parseProduct(req.body);
    const { rows: [r] } = await db.query(
      'INSERT INTO products (name, description, price_cents, stock) VALUES ($1,$2,$3,$4) RETURNING *',
      [p.name, p.description ?? '', p.price_cents, p.stock]);
    await invalidate([]);
    await publishEvent(redis, 'product.created', { productId: r.id, name: r.name });
    res.status(201).json(toProduct(r));
  });

  app.patch('/products/:id', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const p = parseProduct(req.body, { partial: true });
    const cols = Object.keys(p);
    if (!cols.length) throw new HttpError(400, 'nothing to update');
    const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
    const { rows: [r] } = await db.query(
      `UPDATE products SET ${sets}, updated_at = now() WHERE id = $1 RETURNING *`, [id, ...cols.map((c) => p[c])]);
    if (!r) throw new HttpError(404, 'product not found');
    await invalidate([id]);
    res.json(toProduct(r));
  });

  app.delete('/products/:id', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const { rowCount } = await db.query('DELETE FROM products WHERE id = $1', [id]);
    if (!rowCount) throw new HttpError(404, 'product not found');
    await invalidate([id]);
    res.status(204).end();
  });

  // ---- Service-to-service (used by order-service; not reachable via the gateway) ----
  app.post('/internal/reserve', requireServiceCaller, async (req, res) => {
    const items = parseItems(req.body);
    const reserved = await withTx(db, async (tx) => {
      const out = [];
      for (const { productId, quantity } of items) {
        const { rows: [p] } = await tx.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [productId]);
        if (!p) throw new HttpError(404, `product ${productId} not found`);
        if (p.stock < quantity) {
          throw new HttpError(409, `insufficient stock for "${p.name}"`, { productId, available: p.stock, requested: quantity });
        }
        await tx.query('UPDATE products SET stock = stock - $2, updated_at = now() WHERE id = $1', [productId, quantity]);
        out.push({ productId, name: p.name, unitPriceCents: p.price_cents, quantity, remainingStock: p.stock - quantity });
      }
      return out;
    });
    await invalidate(items.map((i) => i.productId));
    res.json({ items: reserved });
  });

  app.post('/internal/release', requireServiceCaller, async (req, res) => {
    const items = parseItems(req.body);
    await withTx(db, async (tx) => {
      for (const { productId, quantity } of items) {
        await tx.query('UPDATE products SET stock = stock + $2, updated_at = now() WHERE id = $1', [productId, quantity]);
      }
    });
    await invalidate(items.map((i) => i.productId));
    res.json({ released: items });
  });

  finalize(app, log);
  listen(app, { port: PORT, log, onClose: async () => { await db.end(); redis.disconnect(); } });
}

main().catch((err) => { log.error('fatal', { err: err.stack }); process.exit(1); });
