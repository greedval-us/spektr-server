import { lockSql } from '../../../../db/lock-keys.js';
/** @typedef {{client: import('pg').PoolClient, keys: Map<string, () => void>, onLoss: () => void}} LockConnection */

// All active MTProto keys on this server share one PostgreSQL connection.
// Session-level advisory locks are released by PostgreSQL if that connection dies.
/** @param {import('pg').Pool} pool */
export function createSessionKeyLocks(pool) {
  /** @type {LockConnection | undefined} */
  let connection;
  let tail = Promise.resolve();

  /** @template T @param {() => Promise<T>} operation */
  function serialize(operation) {
    const work = tail.then(operation);
    tail = work.then(() => {}, () => {});
    return work;
  }

  /** @param {LockConnection} state @param {boolean} [lost] */
  function releaseConnection(state, lost = false) {
    if (connection !== state) return;
    connection = undefined;
    state.client.off('error', state.onLoss);
    state.client.off('end', state.onLoss);
    state.client.release(lost);
    if (lost) for (const onLost of state.keys.values()) onLost();
    state.keys.clear();
  }

  /** @param {LockConnection} state @param {string} sql @param {string} key */
  async function query(state, sql, key) {
    try {
      return await state.client.query(sql, [key]);
    } catch (error) {
      releaseConnection(state, true);
      throw error;
    }
  }

  /** @param {string} key @param {() => void} onLost */
  return (key, onLost) => serialize(async () => {
    if (!connection) {
      const client = await pool.connect();
      /** @type {LockConnection} */
      const state = { client, keys: new Map(), onLoss: () => releaseConnection(state, true) };
      connection = state;
      client.once('error', state.onLoss);
      client.once('end', state.onLoss);
    }
    const state = connection;
    if (state.keys.has(key)) return null;
    /** @type {import('pg').QueryResult<{locked: boolean}>} */
    const { rows } = await query(state,
      `SELECT pg_try_advisory_lock(${lockSql.session}) AS locked`, key);
    if (state !== connection) throw new Error('Session lock connection lost.');
    if (!rows[0]?.locked) {
      if (!state.keys.size) releaseConnection(state);
      return null;
    }
    state.keys.set(key, onLost);
    let released = false;
    return () => serialize(async () => {
      if (released || connection !== state) return;
      released = true;
      await query(state, `SELECT pg_advisory_unlock(${lockSql.session})`, key);
      state.keys.delete(key);
      if (!state.keys.size) releaseConnection(state);
    });
  });
}
