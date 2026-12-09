import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from './logger.js';

// bigint -> number (all amounts are paise and stay far below 2^53)
pg.types.setTypeParser(20, (v) => Number(v));
// date -> 'YYYY-MM-DD' string, so a calendar date never shifts with the server time zone
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
  statement_timeout: 15_000,
});

/** `db` below is either the pool or a client inside a transaction. */
pool.on('error', (err) => logger.error({ err }, 'idle database client error'));

export const q = async (db, text, params = []) => (await db.query(text, params)).rows;
export const q1 = async (db, text, params = []) => (await db.query(text, params)).rows[0] ?? null;

/** Runs `fn(client)` in one transaction. Rolls back on any throw. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch((e) => logger.error({ err: e }, 'transaction rollback failed'));
    throw err;
  } finally {
    client.release();
  }
}

export const closePool = () => pool.end();
