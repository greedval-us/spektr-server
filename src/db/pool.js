import pg from 'pg';
import { databaseTimeouts } from '../config/database.js';

export function createPool(connectionString) {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: databaseTimeouts.connectionMs });
  pool.on('error', () => console.error('Потеряно свободное соединение с PostgreSQL'));
  return pool;
}

export async function transaction(pool, action) {
  const client = await pool.connect();
  // pg-pool only handles errors on idle clients. A checked-out connection can
  // emit multiple errors while the transaction callback is between queries.
  let connectionError;
  function onLoss(error) {
    connectionError ??= error ?? new Error('PostgreSQL connection ended during transaction');
  }
  client.on('error', onLoss);
  client.on('end', onLoss);
  let discard = false;
  try {
    await client.query('BEGIN');
    if (connectionError) throw connectionError;
    const result = await action(client);
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (connectionError) throw connectionError;
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.off('error', onLoss);
    client.off('end', onLoss);
    client.release(discard || Boolean(connectionError));
  }
}
