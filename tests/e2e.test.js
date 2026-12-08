// End-to-end tests: frontend <-> gateway <-> 5 services <-> Postgres <-> Redis.
// Talks to the system ONLY through the public gateway, then double-checks the
// database and the cache directly to prove the data really landed where expected.
//
//   GATEWAY_URL=http://localhost:8080 REDIS_URL=redis://localhost:6379 \
//   DATABASE_BASE_URL=postgres://app:app_password@localhost:5432 node --test e2e.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Redis = require('ioredis');
const { Client } = require('pg');

const GW = process.env.GATEWAY_URL || 'http://localhost:8080';
const ADMIN = { email: process.env.ADMIN_EMAIL || 'admin@shop.local', password: process.env.ADMIN_PASSWORD || 'admin123' };
const DIRECT = { product: process.env.PRODUCT_DIRECT_URL || 'http://localhost:3002' };

let redis;
const dbs = {};
const ctx = {};
const uniq = () => crypto.randomBytes(4).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${GW}/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function waitFor(fn, { timeout = 8000, interval = 200 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error('condition not met in time');
}

async function register(name = 'Tester') {
  const email = `user-${uniq()}@test.local`;
  const r = await api('/users/register', { method: 'POST', body: { email, name, password: 'secret123' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { ...r.data, email };
}

const productStock = async (id) => (await api(`/products/${id}`)).data.stock;

before(async () => {
  redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
  const base = process.env.DATABASE_BASE_URL || 'postgres://app:app_password@localhost:5432';
  for (const name of ['users', 'products', 'orders', 'notifications']) {
    dbs[name] = new Client({ connectionString: `${base}/${name}_db` });
    await dbs[name].connect();
  }
  await redis.del(...(await redis.keys('ratelimit:*')).concat('noop'));
});

after(async () => {
  redis.disconnect();
  await Promise.all(Object.values(dbs).map((c) => c.end()));
});

// ---------------------------------------------------------------- health
test('every service reports healthy DB + cache through the gateway', async () => {
  const r = await api('/health');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (const name of ['users', 'products', 'orders', 'notifications']) {
    assert.equal(r.data.services[name].status, 'up', name);
    assert.equal(r.data.services[name].db, 'up', `${name} db`);
    assert.equal(r.data.services[name].redis, 'up', `${name} redis`);
  }
  assert.equal(r.data.services.notifications.consumer, 'up');
  assert.equal(r.data.services.gateway.redis, 'up');
});

// ---------------------------------------------------------------- frontend
test('gateway serves the frontend (index, assets, SPA fallback)', async () => {
  const index = await fetch(`${GW}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<title>Microshop<\/title>/);
  const js = await fetch(`${GW}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  const jsText = await js.text();
  // The frontend calls exactly the API routes the gateway exposes.
  for (const route of ['/users/login', '/users/register', '/users/logout', '/products', '/orders', '/notifications', '/notifications/unread-count', '/users']) {
    assert.ok(jsText.includes(`'${route}`) || jsText.includes(`\`${route}`), `frontend uses ${route}`);
  }
  const css = await fetch(`${GW}/styles.css`);
  assert.equal(css.status, 200);
  const deep = await fetch(`${GW}/some/deep/link`);
  assert.equal(deep.status, 200);
  assert.match(await deep.text(), /Microshop/);
  const unknownApi = await api('/nope');
  assert.equal(unknownApi.status, 404);
});

// ---------------------------------------------------------------- security
test('services reject traffic that bypasses the gateway', async () => {
  const r = await fetch(`${DIRECT.product}/products`);
  assert.equal(r.status, 401);
});

test('auth is enforced and identity headers cannot be spoofed', async () => {
  assert.equal((await api('/orders')).status, 401);
  assert.equal((await api('/orders', { headers: { 'x-user-id': '1', 'x-user-role': 'admin' } })).status, 401);
  assert.equal((await api('/orders', { token: 'not.a.jwt' })).status, 401);
  assert.equal((await api('/users', { method: 'GET' })).status, 401);
});

test('internal service routes are not reachable from outside', async () => {
  const body = { items: [{ productId: 1, quantity: 1 }] };
  const user = await register();
  const r1 = await api('/products/..%2Finternal/reserve', { method: 'POST', body, token: user.token });
  assert.equal(r1.status, 400);
  // fetch() normalises %2e%2e client-side to /api/internal/..., which the gateway 404s; raw
  // un-normalised traversal (curl --path-as-is) gets a 400 from the gateway's path guard.
  const r2 = await api('/products/%2e%2e/internal/reserve', { method: 'POST', body, token: user.token });
  assert.ok([400, 404].includes(r2.status), `got ${r2.status}`);
  const r3 = await api('/internal/reserve', { method: 'POST', body, token: user.token });
  assert.equal(r3.status, 404);
});

// ---------------------------------------------------------------- users
test('register validates input and rejects duplicates', async () => {
  const bad = await api('/users/register', { method: 'POST', body: { email: 'nope', name: 'x', password: '1' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.details.email && bad.data.details.name && bad.data.details.password);
  const badJson = await api('/users/register', { method: 'POST', body: '{oops' });
  assert.equal(badJson.status, 400);

  const u = await register('Menna');
  assert.equal(u.user.role, 'customer');
  assert.ok(u.token);
  const dup = await api('/users/register', { method: 'POST', body: { email: u.email.toUpperCase(), name: 'Again', password: 'secret123' } });
  assert.equal(dup.status, 409);

  const { rows } = await dbs.users.query('SELECT * FROM users WHERE email = $1', [u.email]);
  assert.equal(rows.length, 1, 'user persisted in users_db');
  assert.notEqual(rows[0].password_hash, 'secret123');
  assert.match(rows[0].password_hash, /^\$2[aby]\$/, 'password stored as bcrypt hash');
  ctx.alice = u;
});

test('login works, wrong password fails', async () => {
  const wrong = await api('/users/login', { method: 'POST', body: { email: ctx.alice.email, password: 'wrong-pass' } });
  assert.equal(wrong.status, 401);
  const ok = await api('/users/login', { method: 'POST', body: { email: ctx.alice.email, password: 'secret123' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.email, ctx.alice.email);
  ctx.alice.token = ok.data.token;
  const admin = await api('/users/login', { method: 'POST', body: ADMIN });
  assert.equal(admin.status, 200, 'seeded admin can log in');
  assert.equal(admin.data.user.role, 'admin');
  ctx.admin = admin.data;
});

test('/users/me is cached in Redis and invalidated on update', async () => {
  const id = ctx.alice.user.id;
  await redis.del(`user:${id}`);
  const first = await api('/users/me', { token: ctx.alice.token });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-cache'), 'MISS');
  assert.ok(await redis.exists(`user:${id}`), 'profile written to cache');
  const second = await api('/users/me', { token: ctx.alice.token });
  assert.equal(second.headers.get('x-cache'), 'HIT');

  const upd = await api('/users/me', { method: 'PATCH', token: ctx.alice.token, body: { name: 'Alice Renamed' } });
  assert.equal(upd.status, 200);
  const third = await api('/users/me', { token: ctx.alice.token });
  assert.equal(third.headers.get('x-cache'), 'MISS');
  assert.equal(third.data.name, 'Alice Renamed');
});

test('admin-only endpoints are protected by role', async () => {
  assert.equal((await api('/users', { token: ctx.alice.token })).status, 403);
  const r = await api('/users', { token: ctx.admin.token });
  assert.equal(r.status, 200);
  assert.ok(r.data.some((u) => u.email === ctx.alice.email));
  assert.ok(r.data.every((u) => !('password_hash' in u) && !('passwordHash' in u)), 'no password hashes leak');
});

// ---------------------------------------------------------------- products + cache
test('product catalogue is served from Postgres then from Redis', async () => {
  await redis.del('products:all');
  const a = await api('/products');
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('x-cache'), 'MISS');
  assert.ok(a.data.length >= 6, 'seeded products present');
  const b = await api('/products');
  assert.equal(b.headers.get('x-cache'), 'HIT');
  assert.deepEqual(b.data, a.data);
  const { rows } = await dbs.products.query('SELECT count(*)::int AS n FROM products');
  assert.equal(rows[0].n, a.data.length, 'API matches DB');
  assert.equal((await api('/products/999999')).status, 404);
});

test('admin creates a product; cache is invalidated; customers cannot', async () => {
  const body = { name: `Test Widget ${uniq()}`, description: 'e2e', priceCents: 1250, stock: 5 };
  assert.equal((await api('/products', { method: 'POST', body, token: ctx.alice.token })).status, 403);
  assert.equal((await api('/products', { method: 'POST', body: { ...body, priceCents: -1 }, token: ctx.admin.token })).status, 400);

  await api('/products'); // warm cache
  const created = await api('/products', { method: 'POST', body, token: ctx.admin.token });
  assert.equal(created.status, 201);
  assert.equal(await redis.exists('products:all'), 0, 'list cache invalidated');
  const list = await api('/products');
  assert.equal(list.headers.get('x-cache'), 'MISS');
  assert.ok(list.data.some((p) => p.id === created.data.id));
  ctx.widget = created.data;

  const second = await api('/products', { method: 'POST', body: { ...body, name: `Other ${uniq()}`, priceCents: 300, stock: 100 }, token: ctx.admin.token });
  ctx.other = second.data;
});

// ---------------------------------------------------------------- orders (cross-service)
test('placing an order reserves stock, persists order, and refreshes caches', async () => {
  await api(`/products/${ctx.widget.id}`); // warm the item cache
  const r = await api('/orders', {
    method: 'POST', token: ctx.alice.token,
    body: { items: [{ productId: ctx.widget.id, quantity: 2 }, { productId: ctx.other.id, quantity: 3 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.status, 'confirmed');
  assert.equal(r.data.totalCents, 2 * 1250 + 3 * 300, 'total computed from product-service prices');
  assert.equal(r.data.items.length, 2);
  ctx.order = r.data;

  // Product service: stock decremented, and the API is not serving stale cache.
  assert.equal(await productStock(ctx.widget.id), 3);
  assert.equal(await productStock(ctx.other.id), 97);
  const { rows: [p] } = await dbs.products.query('SELECT stock FROM products WHERE id = $1', [ctx.widget.id]);
  assert.equal(p.stock, 3);

  // Order service DB.
  const { rows: items } = await dbs.orders.query('SELECT * FROM order_items WHERE order_id = $1', [r.data.id]);
  assert.equal(items.length, 2);

  // Orders list caching.
  const l1 = await api('/orders', { token: ctx.alice.token });
  assert.equal(l1.headers.get('x-cache'), 'MISS');
  assert.equal(l1.data[0].id, r.data.id);
  const l2 = await api('/orders', { token: ctx.alice.token });
  assert.equal(l2.headers.get('x-cache'), 'HIT');
});

test('order validation and insufficient stock (no partial reservation)', async () => {
  const t = ctx.alice.token;
  assert.equal((await api('/orders', { method: 'POST', token: t, body: { items: [] } })).status, 400);
  assert.equal((await api('/orders', { method: 'POST', token: t, body: { items: [{ productId: ctx.widget.id, quantity: 0 }] } })).status, 400);
  assert.equal((await api('/orders', { method: 'POST', token: t, body: { items: [{ productId: 999999, quantity: 1 }] } })).status, 404);

  const before = [await productStock(ctx.widget.id), await productStock(ctx.other.id)];
  const r = await api('/orders', {
    method: 'POST', token: t,
    body: { items: [{ productId: ctx.other.id, quantity: 1 }, { productId: ctx.widget.id, quantity: 50 }] },
  });
  assert.equal(r.status, 409);
  assert.equal(r.data.details.available, 3);
  assert.deepEqual([await productStock(ctx.widget.id), await productStock(ctx.other.id)], before, 'transaction rolled back');
});

test('idempotency key prevents double orders on retry', async () => {
  const key = crypto.randomUUID();
  const body = { items: [{ productId: ctx.other.id, quantity: 1 }] };
  const stock0 = await productStock(ctx.other.id);
  const a = await api('/orders', { method: 'POST', token: ctx.alice.token, body, headers: { 'idempotency-key': key } });
  const b = await api('/orders', { method: 'POST', token: ctx.alice.token, body, headers: { 'idempotency-key': key } });
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.headers.get('idempotent-replay'), 'true');
  assert.equal(a.data.id, b.data.id);
  assert.equal(await productStock(ctx.other.id), stock0 - 1, 'stock reserved once');
});

test('users cannot see each other\'s orders', async () => {
  const bob = await register('Bob');
  assert.equal((await api(`/orders/${ctx.order.id}`, { token: bob.token })).status, 404);
  assert.equal((await api(`/orders/${ctx.order.id}/cancel`, { method: 'POST', token: bob.token })).status, 404);
  assert.deepEqual((await api('/orders', { token: bob.token })).data, []);
  assert.equal((await api(`/orders/${ctx.order.id}`, { token: ctx.alice.token })).status, 200);
  assert.equal((await api(`/orders/${ctx.order.id}`, { token: ctx.admin.token })).status, 200, 'admin can see any order');
});

test('cancelling an order releases stock back to product-service', async () => {
  const r = await api(`/orders/${ctx.order.id}/cancel`, { method: 'POST', token: ctx.alice.token });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'cancelled');
  assert.equal(await productStock(ctx.widget.id), 5);
  assert.equal((await api(`/orders/${ctx.order.id}/cancel`, { method: 'POST', token: ctx.alice.token })).status, 409);
  const list = await api('/orders', { token: ctx.alice.token });
  assert.equal(list.data.find((o) => o.id === ctx.order.id).status, 'cancelled', 'orders cache invalidated');
});

test('concurrent orders never oversell', async () => {
  const p = (await api('/products', { method: 'POST', token: ctx.admin.token, body: { name: `Limited ${uniq()}`, priceCents: 100, stock: 5 } })).data;
  const buyers = await Promise.all(Array.from({ length: 4 }, () => register('Buyer')));
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    api('/orders', { method: 'POST', token: buyers[i % 4].token, body: { items: [{ productId: p.id, quantity: 1 }] } })));
  const ok = attempts.filter((a) => a.status === 201).length;
  const conflicts = attempts.filter((a) => a.status === 409).length;
  assert.equal(ok, 5, `exactly 5 should succeed, got ${attempts.map((a) => a.status)}`);
  assert.equal(conflicts, 7);
  assert.equal(await productStock(p.id), 0);
});

// ---------------------------------------------------------------- notifications (async via Redis Streams)
test('events flow through Redis Streams into notifications', async () => {
  const t = ctx.alice.token;
  const list = await waitFor(async () => {
    const r = await api('/notifications', { token: t });
    const msgs = r.data.map((n) => n.type);
    return msgs.includes('user.registered') && msgs.includes('order.created') && msgs.includes('order.cancelled') ? r.data : null;
  });
  assert.ok(list.find((n) => n.type === 'user.registered').message.includes('Welcome'));
  assert.ok(list.find((n) => n.type === 'order.created' && n.data.orderId === ctx.order.id));

  const { rows } = await dbs.notifications.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1', [ctx.alice.user.id]);
  assert.equal(rows[0].n, list.length, 'API matches notifications_db');

  const c1 = await api('/notifications/unread-count', { token: t });
  assert.equal(c1.data.count, list.length);
  const c2 = await api('/notifications/unread-count', { token: t });
  assert.equal(c2.headers.get('x-cache'), 'HIT');

  const one = await api(`/notifications/${list[0].id}/read`, { method: 'POST', token: t });
  assert.equal(one.data.read, true);
  assert.equal((await api('/notifications/unread-count', { token: t })).data.count, list.length - 1);
  await api('/notifications/read-all', { method: 'POST', token: t });
  assert.equal((await api('/notifications/unread-count', { token: t })).data.count, 0);

  // Every event was acknowledged by the consumer group.
  const pending = await redis.xpending('events', 'notification-service');
  assert.equal(Number(pending[0]), 0, 'no unacked events');
});

test('a user cannot mark someone else\'s notification as read', async () => {
  const bob = await register('Bob2');
  const aliceNotes = (await api('/notifications', { token: ctx.alice.token })).data;
  assert.equal((await api(`/notifications/${aliceNotes[0].id}/read`, { method: 'POST', token: bob.token })).status, 404);
});

// ---------------------------------------------------------------- logout + rate limit
test('logout revokes the token immediately (Redis blacklist)', async () => {
  const s = await api('/users/login', { method: 'POST', body: { email: ctx.alice.email, password: 'secret123' } });
  const token = s.data.token;
  assert.equal((await api('/orders', { token })).status, 200);
  assert.equal((await api('/users/logout', { method: 'POST', token })).status, 204);
  assert.equal((await api('/orders', { token })).status, 401);
  const jti = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).jti;
  const ttl = await redis.ttl(`revoked:${jti}`);
  assert.ok(ttl > 0 && ttl <= 3600, `revocation TTL matches token lifetime (${ttl})`);
  assert.equal((await api('/orders', { token: ctx.alice.token })).status, 200, 'other sessions unaffected');
});

test('gateway applies Redis-backed rate limit headers', async () => {
  const r = await api('/products');
  assert.ok(Number(r.headers.get('x-ratelimit-limit')) > 0);
  assert.ok(r.headers.get('x-ratelimit-remaining') !== null);
  assert.ok((await redis.keys('ratelimit:*')).length > 0);
});
