import { lockSql } from '../../../../db/lock-keys.js';

function lockFailure(message) {
  return Object.assign(new Error(message), { code: 'ABORTED' });
}

// A checked-out pg client has no pool error listener. Losing the connection
// releases its advisory locks, including while we are waiting for Telegram.
export async function withSessionLocks(pool, run) {
  const client = await pool.connect();
  const acquired = [];
  const controller = new AbortController();
  const { signal } = controller;
  const lost = () => controller.abort(lockFailure('Lost PostgreSQL session locks'));
  client.on('error', lost);
  client.on('end', lost);

  let discard = false;
  const db = {
    signal,
    discard() { discard = true; },
    async query(...args) {
      signal.throwIfAborted();
      if (discard) throw lockFailure('PostgreSQL transaction could not roll back');
      const result = await client.query(...args);
      signal.throwIfAborted();
      return result;
    },
  };

  async function tryLock(key, shared = false) {
    const suffix = shared ? '_shared' : '';
    const result = await db.query(`SELECT pg_try_advisory_lock${suffix}(${lockSql.key}) AS locked`, [key]);
    if (!result.rows[0].locked) return false;
    acquired.push({ key, suffix });
    return true;
  }

  async function lock(key, shared = false) {
    if (!await tryLock(key, shared)) throw lockFailure('Operation in progress');
  }

  try {
    const result = await run(db, lock, tryLock);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // SDKs can translate cancellation into a generic transport error.
    throw signal.aborted ? signal.reason : error;
  } finally {
    for (const { key, suffix } of acquired.reverse()) {
      if (discard || signal.aborted) break;
      try { await client.query(`SELECT pg_advisory_unlock${suffix}(${lockSql.key})`, [key]); }
      catch { discard = true; break; }
    }
    client.removeListener('end', lost);
    client.removeListener('error', lost);
    client.release(discard || signal.aborted);
  }
}
