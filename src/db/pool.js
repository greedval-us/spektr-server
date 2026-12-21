import { logEvent } from '../shared/logger.ts';
import pg from 'pg';
import { databaseTimeouts } from '../config/database.js';
import { transactionOnClient } from './transaction-on-client.ts';

/** @param {string} [connectionString]
 * @param {number} [max] */
export function createPool(connectionString, max = 10) {
  const pool = new pg.Pool({ max, connectionString, connectionTimeoutMillis: databaseTimeouts.connectionMs });
  pool.on('error', () => logEvent('database.idle.lost'));
  return pool;
}

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function transaction(pool, action) {
  const client = await pool.connect();
  // pg-pool only handles errors on idle clients. A checked-out connection can
  // emit multiple errors while the transaction callback is between queries.
  /** @type {Error | undefined} */
  let connectionError;
  /** @param {Error} [error] */
  function onLoss(error) {
    connectionError ??= error ?? new Error('PostgreSQL connection ended during transaction');
  }
  client.on('error', onLoss);
  client.on('end', onLoss);
  let discard = false;
  /** @template R @param {() => Promise<R>} run */
  async function guarded(run) {
    if (connectionError) throw connectionError;
    try {
      const result = await run();
      if (connectionError) throw connectionError;
      return result;
    } catch (error) {
      throw connectionError ?? error;
    }
  }
  const connection = {
    /** @param {string} sql */
    query: sql => guarded(() => client.query(sql)),
    discard() { discard = true; },
  };
  try {
    return await transactionOnClient(connection, () => guarded(() => action(client)));
  } finally {
    client.off('error', onLoss);
    client.off('end', onLoss);
    client.release(discard || Boolean(connectionError));
  }
}
