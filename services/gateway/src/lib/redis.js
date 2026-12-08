const Redis = require('ioredis');

const EVENTS_STREAM = 'events';

/** Creates a Redis client and waits until it is ready. */
async function connectRedis({ url, log, name = 'main' }) {
  const client = new Redis(url, { maxRetriesPerRequest: 3, lazyConnect: true });
  client.on('error', (err) => log.warn('redis error', { name, err: err.message }));
  for (let i = 1; ; i++) {
    try {
      await client.connect();
      await client.ping();
      log.info('redis connected', { name });
      return client;
    } catch (err) {
      if (i >= 30) throw err;
      log.warn('redis not ready, retrying', { attempt: i, err: err.message });
      client.disconnect();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Cache-aside helper: returns { value, hit }. */
async function cached(redis, key, ttlSeconds, loader) {
  try {
    const raw = await redis.get(key);
    if (raw !== null) return { value: JSON.parse(raw), hit: true };
  } catch {
    // Cache is an optimisation: if Redis is down we fall through to the DB.
  }
  const value = await loader();
  if (value !== undefined && value !== null) {
    redis.set(key, JSON.stringify(value), 'EX', ttlSeconds).catch(() => {});
  }
  return { value, hit: false };
}

/** Publishes a domain event on the shared Redis Stream. */
async function publishEvent(redis, type, payload) {
  return redis.xadd(EVENTS_STREAM, 'MAXLEN', '~', '10000', '*',
    'type', type, 'payload', JSON.stringify(payload), 'ts', new Date().toISOString());
}

module.exports = { connectRedis, cached, publishEvent, EVENTS_STREAM };
