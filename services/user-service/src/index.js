const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { makeLogger } = require('./lib/log');
const { connectDb } = require('./lib/db');
const { connectRedis, cached, publishEvent } = require('./lib/redis');
const { HttpError, createApp, finalize, requireUser, requireAdmin, listen } = require('./lib/http');

const log = makeLogger('user-service');
const PORT = Number(process.env.PORT || 3001);
const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_TTL_SECONDS = Number(process.env.TOKEN_TTL_SECONDS || 3600);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS users (
     id            SERIAL PRIMARY KEY,
     email         TEXT NOT NULL UNIQUE,
     name          TEXT NOT NULL,
     password_hash TEXT NOT NULL,
     role          TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','admin')),
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.created_at });

function signToken(user) {
  return jwt.sign(
    { sub: String(user.id), email: user.email, role: user.role, name: user.name },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL_SECONDS, jwtid: crypto.randomUUID() },
  );
}

async function main() {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is required');
  const db = await connectDb({ url: process.env.DATABASE_URL, migrations: MIGRATIONS, log });
  const redis = await connectRedis({ url: process.env.REDIS_URL, log });

  // Seed an admin account so products can be managed from the UI.
  const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase();
  if (adminEmail && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
    await db.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ($1, 'Admin', $2, 'admin')
       ON CONFLICT (email) DO NOTHING`, [adminEmail, hash]);
  }

  const app = createApp({
    log,
    health: async () => ({
      db: await db.query('SELECT 1').then(() => 'up', () => 'down'),
      redis: await redis.ping().then(() => 'up', () => 'down'),
    }),
  });

  app.post('/users/register', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    const errors = {};
    if (!EMAIL_RE.test(email)) errors.email = 'valid email required';
    if (name.length < 2 || name.length > 80) errors.name = 'name must be 2-80 characters';
    if (password.length < 6) errors.password = 'password must be at least 6 characters';
    if (Object.keys(errors).length) throw new HttpError(400, 'validation failed', errors);

    const hash = await bcrypt.hash(password, 10);
    let user;
    try {
      ({ rows: [user] } = await db.query(
        'INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING *', [email, name, hash]));
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, 'email already registered');
      throw err;
    }
    await publishEvent(redis, 'user.registered', { userId: user.id, email: user.email, name: user.name });
    res.status(201).json({ user: publicUser(user), token: signToken(user) });
  });

  app.post('/users/login', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    // Brute-force protection: max 10 failed attempts per email per 15 minutes.
    const failKey = `login-fail:${email}`;
    const fails = Number(await redis.get(failKey)) || 0;
    if (fails >= 10) throw new HttpError(429, 'too many failed attempts, try again later');

    const { rows: [user] } = await db.query('SELECT * FROM users WHERE email = $1', [email]);
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      await redis.multi().incr(failKey).expire(failKey, 900).exec();
      throw new HttpError(401, 'invalid email or password');
    }
    await redis.del(failKey);
    res.json({ user: publicUser(user), token: signToken(user) });
  });

  app.post('/users/logout', requireUser, async (req, res) => {
    // The gateway checks this key on every request, so the token stops working immediately.
    const ttl = req.user.exp ? Math.max(1, req.user.exp - Math.floor(Date.now() / 1000)) : TOKEN_TTL_SECONDS;
    if (req.user.jti) await redis.set(`revoked:${req.user.jti}`, '1', 'EX', ttl);
    res.status(204).end();
  });

  app.get('/users/me', requireUser, async (req, res) => {
    const { value, hit } = await cached(redis, `user:${req.user.id}`, 300, async () => {
      const { rows: [u] } = await db.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
      return u ? publicUser(u) : null;
    });
    if (!value) throw new HttpError(404, 'user not found');
    res.set('x-cache', hit ? 'HIT' : 'MISS').json(value);
  });

  app.patch('/users/me', requireUser, async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (name.length < 2 || name.length > 80) throw new HttpError(400, 'name must be 2-80 characters');
    const { rows: [u] } = await db.query('UPDATE users SET name = $1 WHERE id = $2 RETURNING *', [name, req.user.id]);
    await redis.del(`user:${req.user.id}`);
    res.json(publicUser(u));
  });

  app.get('/users', requireAdmin, async (req, res) => {
    const { rows } = await db.query('SELECT * FROM users ORDER BY id');
    res.json(rows.map(publicUser));
  });

  finalize(app, log);
  listen(app, { port: PORT, log, onClose: async () => { await db.end(); redis.disconnect(); } });
}

main().catch((err) => { log.error('fatal', { err: err.stack }); process.exit(1); });
