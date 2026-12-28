import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createCleanupStore } from '../src/modules/sessions/infrastructure/postgres/cleanup.js';
import { executeCleanup } from '../src/modules/sessions/application/cleanup-execution.js';

function fixture(intercept = () => {}) {
  const queries = [];
  const releases = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql) {
      queries.push(sql);
      intercept(sql);
      return { rowCount: 1, rows: [{ id: '42', n: 0 }] };
    },
    release(discard) { releases.push(discard); },
  });
  const store = createCleanupStore({ connect: async () => client });
  const begin = () => store.begin('reader', '1', 'plan', []);
  function assertReleased(discard) {
    assert.deepEqual(releases, [discard]);
    assert.equal(client.listenerCount('error'), 0);
    assert.equal(client.listenerCount('end'), 0);
  }
  return { begin, client, queries, assertReleased };
}

test('cleanup holds the account across both transactions and serializes publication only during finalization', async () => {
  const { begin, queries, assertReleased } = fixture();
  const lease = await begin();
  await lease.record('1', 'removed');
  await lease.finish({ live: [] });
  await Promise.all([lease.release(), lease.release()]);
  assertReleased(false);
  const sequence = queries.flatMap(sql => sql.match(/pg_advisory_\w+|^BEGIN$|^COMMIT$/) ?? []);
  assert.deepEqual(sequence, ['BEGIN', 'pg_advisory_lock', 'COMMIT',
    'BEGIN', 'pg_advisory_xact_lock', 'COMMIT', 'pg_advisory_unlock']);
  const publication = queries.findIndex(sql => sql.includes(':spektr-snapshot:'));
  assert.ok(publication > queries.indexOf('COMMIT'));
  assert.ok(publication < queries.findIndex(sql => sql.includes('UPDATE telegram_join_targets t')));
  assert.ok(publication < queries.findIndex(sql => sql.includes('INSERT INTO telegram_reply_archives')));
  const count = queries.length;
  await assert.rejects(lease.record('1', 'removed'), { code: 'UNAVAILABLE' });
  await assert.rejects(lease.finish({ live: [] }), { code: 'UNAVAILABLE' });
  assert.equal(queries.length, count);
});

for (const [code, statement, locked] of [
  ['55P03', 'pg_advisory_lock', false],
  ['23505', 'INSERT INTO telegram_cleanup_runs', true],
]) {
  test(`cleanup start rolls back ${code} and releases only an acquired lock`, async () => {
    const { begin, queries, assertReleased } = fixture(sql => {
      if (sql.includes(statement)) throw Object.assign(new Error(), { code });
    });
    await assert.rejects(begin(), { code: 'ABORTED' });
    assertReleased(false);
    const rollback = queries.indexOf('ROLLBACK');
    assert.ok(rollback > 0);
    assert.equal(queries.length - rollback, locked ? 2 : 1);
    if (locked) assert.match(queries.at(-1), /pg_advisory_unlock/);
  });
}

test('a lost cleanup lock prevents more SQL and discards the disconnected client', async () => {
  const { begin, client, queries, assertReleased } = fixture();
  const lease = await begin();
  const count = queries.length;
  client.emit('error', new Error('connection lost'));
  client.emit('end');
  assert.throws(lease.check, { code: 'UNAVAILABLE' });
  await assert.rejects(lease.finish({ live: [] }), { code: 'UNAVAILABLE' });
  await lease.release();
  assertReleased(true);
  assert.equal(queries.length, count);
});

test('failed cleanup finalization preserves the first error and discards a failed rollback', async () => {
  const error = new Error('failed to reconcile');
  const { begin, queries, assertReleased } = fixture(sql => {
    if (sql.includes('SELECT count(*)')) throw error;
    if (sql === 'ROLLBACK') throw new Error('connection lost');
  });
  await assert.rejects(executeCleanup({
    accountName: 'reader', plan: { dialogs: [], userId: '1' }, lease: await begin(),
    isCurrent: () => true, cleanup: { list: async () => [] }, refreshMemberships: async () => true,
  }), cause => cause === error);
  assertReleased(true);
  assert.equal(queries.at(-1), 'ROLLBACK');
});

test('a client with a possibly outstanding cleanup lock cannot return to the pool', async () => {
  const { begin, assertReleased } = fixture(sql => {
    if (sql.includes('pg_advisory_unlock')) throw new Error('unlock failed');
  });
  const lease = await begin();
  await lease.release();
  assertReleased(true);
});

test('an account changed during verification cannot supply a fresh membership snapshot', async () => {
  let lists = 0;
  let refreshed = false;
  let result;
  await executeCleanup({
    accountName: 'reader', plan: { dialogs: [], userId: '1' },
    lease: { check() {}, finish(report) { result = report; }, release() {} },
    isCurrent: () => lists < 2, cleanup: { async list() { lists++; return []; } },
    refreshMemberships: async () => { refreshed = true; return true; },
  });
  assert.equal(lists, 2);
  assert.equal(refreshed, false);
  assert.equal(result.incomplete, true);
  assert.equal(result.live, null);
});
