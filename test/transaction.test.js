import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createPool, transaction } from '../src/db/pool.js';

function fixture() {
  const queries = [];
  const releases = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql) { queries.push(sql); },
    release(discard) { releases.push(discard); },
  });
  return { pool: { connect: async () => client }, client, queries, releases };
}

test('a transaction reports the first connection error and discards the client without further SQL', async () => {
  const { pool, client, queries, releases } = fixture();
  const lost = new Error('connection lost');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const result = transaction(pool, async () => {
    started.resolve();
    await resume.promise;
    return 'stale';
  });
  await started.promise;
  try {
    client.emit('error', lost);
    client.emit('error', new Error('socket closed'));
    client.emit('end');
  } finally { resume.resolve(); }
  await assert.rejects(result, error => error === lost);
  assert.deepEqual(queries, ['BEGIN']);
  assert.deepEqual(releases, [true]);
  assert.equal(client.listenerCount('error'), 0);
  assert.equal(client.listenerCount('end'), 0);
});

test('a connection ending without an error cannot commit a stale result', async () => {
  const { pool, client, queries, releases } = fixture();
  await assert.rejects(transaction(pool, async () => { client.emit('end'); }));
  assert.deepEqual(queries, ['BEGIN']);
  assert.deepEqual(releases, [true]);
});

test('losing the client while committing rejects the result and skips further SQL', async () => {
  const { pool, client, queries, releases } = fixture();
  const lost = new Error('commit not confirmed');
  client.query = async sql => {
    queries.push(sql);
    if (sql === 'COMMIT') client.emit('error', lost);
  };
  await assert.rejects(transaction(pool, async () => 42), error => error === lost);
  assert.deepEqual(queries, ['BEGIN', 'COMMIT']);
  assert.deepEqual(releases, [true]);
});

test('a failed rollback discards the pooled client and preserves the operation error', async () => {
  const { pool, client, queries, releases } = fixture();
  const failure = new Error('action failed');
  client.query = async sql => {
    queries.push(sql);
    if (sql === 'ROLLBACK') throw new Error('rollback failed');
  };
  await assert.rejects(transaction(pool, async () => { throw failure; }), error => error === failure);
  assert.deepEqual(queries, ['BEGIN', 'ROLLBACK']);
  assert.deepEqual(releases, [true]);
});

test('a healthy transaction commits or rolls back and leaves no listeners on the next checkout', async () => {
  const { pool, client, queries, releases } = fixture();
  const failure = new Error('invalid operation');
  assert.equal(await transaction(pool, async () => 42), 42);
  await assert.rejects(transaction(pool, async () => { throw failure; }), error => error === failure);
  assert.deepEqual(queries, ['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK']);
  assert.deepEqual(releases, [false, false]);
  assert.equal(client.listenerCount('error'), 0);
  assert.equal(client.listenerCount('end'), 0);
});

test('PostgreSQL idle transaction timeout rejects the operation and the pool recovers', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
  timeout: 15_000,
}, async t => {
  const pool = createPool(process.env.TEST_DATABASE_URL);
  t.after(() => pool.end());
  await assert.rejects(transaction(pool, async client => {
    const ended = new Promise(resolve => client.once('end', resolve));
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '150ms'");
    await ended;
  }), { code: '25P03' });
  assert.equal(pool.totalCount, 0);
  assert.equal((await pool.query('SELECT 1 AS value')).rows[0].value, 1);
});
