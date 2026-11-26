import pg from 'pg';
import { config } from '../config.js';
import { logger } from '../logger.js';

// Return BIGINT counts as numbers (safe for our ranges).
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));

export function createPool(url = config.databaseUrl, ssl = config.databaseSsl) {
  const pool = new pg.Pool({
    connectionString: url,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (err) => logger.error({ err }, 'postgres pool error'));
  return pool;
}
