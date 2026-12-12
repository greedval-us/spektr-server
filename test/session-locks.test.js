import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createPool } from '../src/db/pool.js';
import test from 'node:test';
import { withSessionLocks } from '../src/modules/sessions/infrastructure/postgres/session-locks.js';
import { transactionOnClient } from '../src/db/transaction-on-client.ts';
import { processTargetRemoval } from '../src/modules/targets/infrastructure/queue-maintenance.ts';

function fixture() {
  const released = [];
  const queries = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql, params) {
      queries.push([sql, params]);
      return { rows: [{ locked: true }] };
    },
    release(discard) { released.push(discard); },
  });
  return { client, queries, released, pool: { connect: async () => client } };
}

test('a rollback failure retains the cause and discards the connection together with its locks', async () => {
  const { pool, client, released } = fixture();
  const commands = [];
  const cause = new Error('assignment failed');
  client.query = async sql => {
    commands.push(sql.split(' ')[0]);
    if (sql === 'ROLLBACK') throw new Error('rollback failed');
    return { rows: [{ locked: true }] };
  };
  await assert.rejects(withSessionLocks(pool, async (db, lock) => {
    await lock('reader');
    return transactionOnClient(db, async () => { throw cause; });
  }), error => error === cause);
  assert.deepEqual(commands, ['SELECT', 'BEGIN', 'ROLLBACK']);
  assert.deepEqual(released, [true]);
});

test('a lost PostgreSQL connection interrupts a pending operation and forbids further queries', async () => {
  const { pool, client, queries, released } = fixture();
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const work = withSessionLocks(pool, async (db, lock) => {
    await lock('account');
    waiting.resolve();
    await resume.promise;
    return db.query('UPDATE after_loss');
  });
  await waiting.promise;
  try {
    client.emit('error', new Error('socket closed'));
    client.emit('error', new Error('socket gone'));
  } finally { resume.resolve(); }
  await assert.rejects(work, { code: 'ABORTED' });
  assert.equal(queries.length, 1);
  assert.deepEqual(released, [true]);
  assert.equal(client.listenerCount('error'), 0);
});

test('loss while a removal is being inspected cancels the account request and prevents leaving', async () => {
  const { pool, client, released } = fixture();
  pool.query = async () => ({ rows: [{ id: '7', account: 'reader' }] });
  const job = { id: '7', account: 'reader', telegram_user_id: '1', target_kind: 'invite_hash', target_value: 'sample' };
  const writes = [];
  client.query = async sql => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.startsWith('SELECT r.*')) return { rows: [job] };
    writes.push(sql);
  };
  let requestSignal;
  const monitor = {
    connectedSessions: () => [{ accountName: 'reader', userId: '1' }],
    targetAccount(name, signal) {
      requestSignal = signal;
      return { userId: '1', async inspect() {
        client.emit('error', new Error('connection lost'));
        return { status: 'joined', chatId: '-5' };
      }, async leaveGroup() { writes.push('leave'); } };
    },
  };
  await assert.rejects(processTargetRemoval(pool, monitor), { code: 'ABORTED' });
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(writes, []);
  assert.deepEqual(released, [true]);
});

test('healthy connections unlock in reverse order and remove the temporary listener on failure', async () => {
  const { pool, client, queries, released } = fixture();
  const error = new Error('unrelated');
  await assert.rejects(withSessionLocks(pool, async (_db, lock) => {
    await lock('first');
    await lock('second', true);
    throw error;
  }), cause => cause === error);
  assert.deepEqual(queries.map(([, params]) => params[0]), ['first', 'second', 'second', 'first']);
  assert.match(queries[2][0], /pg_advisory_unlock_shared/);
  assert.deepEqual(released, [false]);
  assert.equal(client.listenerCount('error'), 0);
});

test('a disconnect invalidates a completed callback and skips unlocking on a dead connection', async () => {
  const { pool, client, queries, released } = fixture();
  await assert.rejects(withSessionLocks(pool, async (_db, lock) => {
    await lock('account');
    client.emit('end');
    return 'stale success';
  }), { code: 'ABORTED' });
  assert.equal(queries.length, 1);
  assert.deepEqual(released, [true]);
  assert.equal(client.listenerCount('end'), 0);
});

test('PostgreSQL releases the lock on disconnect and the pool supplies a new session', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
  timeout: 15_000,
}, async t => {
  const pool = createPool(process.env.TEST_DATABASE_URL);
  t.after(() => pool.end());
  const key = 'test-lock-' + randomUUID();
  let borrowed;
  pool.once('acquire', client => { borrowed = client; });
  await assert.rejects(withSessionLocks(pool, async (_db, lock) => {
    await lock(key);
    const ended = once(borrowed, 'end');
    await borrowed.end();
    await ended;
  }), { code: 'ABORTED' });
  assert.equal(pool.totalCount, 0);
  await withSessionLocks(pool, async (db, lock) => {
    await lock(key);
    assert.equal((await db.query('SELECT 1 AS value')).rows[0].value, 1);
  });
  assert.equal(pool.idleCount, 1);
});
