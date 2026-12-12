import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { lockSql } from './lock-keys.js';

export interface SqlConnection {
  query<Row extends QueryResultRow = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
}
export interface LockedConnection extends SqlConnection {
  signal: AbortSignal;
  discard(): void;
}
type Acquire<T> = (key: string, shared?: boolean) => Promise<T>;
type LockOperation<T> = (db: LockedConnection, lock: Acquire<void>, tryLock: Acquire<boolean>) => Promise<T>;

function lockFailure(message: string) {
  return Object.assign(new Error(message), { code: 'ABORTED' });
}

// A checked-out pg client has no pool error listener. Losing the connection
// releases its advisory locks, including while we are waiting for Telegram.
export async function withSessionLocks<T>(pool: Pool, run: LockOperation<T>): Promise<T> {
  const client = await pool.connect();
  const acquired: { key: string; suffix: string }[] = [];
  const controller = new AbortController();
  const { signal } = controller;
  const lost = () => controller.abort(lockFailure('Lost PostgreSQL session locks'));
  client.on('error', lost);
  client.on('end', lost);

  let discard = false;
  const db: LockedConnection = {
    signal,
    discard() { discard = true; },
    async query<Row extends QueryResultRow>(sql: string, values?: unknown[]) {
      signal.throwIfAborted();
      if (discard) throw lockFailure('PostgreSQL transaction could not roll back');
      const result = await client.query<Row>(sql, values);
      signal.throwIfAborted();
      return result;
    },
  };

  async function tryLock(key: string, shared = false) {
    const suffix = shared ? '_shared' : '';
    const result = await db.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock${suffix}(${lockSql.key}) AS locked`, [key]);
    if (!result.rows[0]?.locked) return false;
    acquired.push({ key, suffix });
    return true;
  }

  async function lock(key: string, shared = false) {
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
