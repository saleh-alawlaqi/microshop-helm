const { Pool } = require('pg');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Connects to Postgres with retries (the DB container may still be booting),
 * then runs this service's idempotent migrations.
 */
async function connectDb({ url, migrations = [], log, attempts = 30 }) {
  const pool = new Pool({ connectionString: url, max: 10 });
  pool.on('error', (err) => log.error('pg pool error', { err: err.message }));

  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch (err) {
      if (i === attempts) throw err;
      log.warn('postgres not ready, retrying', { attempt: i, err: err.message });
      await sleep(1000);
    }
  }

  for (const sql of migrations) await pool.query(sql);
  log.info('postgres connected and migrated');
  return pool;
}

/** Runs fn(client) inside a transaction and always releases the client. */
async function withTx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { connectDb, withTx };
