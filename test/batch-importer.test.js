import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { createTargetCommands } from '../src/modules/targets/application/commands.ts';
import { TargetBatchImporter } from '../src/modules/targets/application/batch-importer.ts';
import { createTargetService } from '../src/modules/targets/index.ts';

test('a batch reorders results by canonical reference and never replays an unknown commit', async () => {
  const input = { references: ['@demo', 'bad!', 'https://t.me/DEMO', '+Abcd'] };
  const importer = new TargetBatchImporter({
    add: assert.fail,
    async insertPending(entries) {
      assert.equal(entries.length, 2);
      return [{ ...entries[1], id: '27' }, { ...entries[0], id: '11' }];
    },
  });
  assert.deepEqual(await importer.run(input), { targetIds: ['11', '', '11', '27'], errorCode: '' });
  const broken = new TargetBatchImporter({ add: assert.fail, insertPending() { throw new Error('connection lost'); } });
  await assert.rejects(broken.run(input), /connection lost/);
});

test('reconciliation preserves duplicate spellings and never writes past the first interruption', async () => {
  const calls = [];
  const importer = new TargetBatchImporter({
    async insertPending(entries) {
      calls.push(entries.map(entry => entry.value));
      const reconcile = entries.filter(entry => ['club', 'stop'].includes(entry.value));
      if (reconcile.length) return { reconcile };
      return entries.map((entry, i) => ({ ...entry, id: String(i + 1) }));
    },
    refresh(force) { calls.push(['refresh', force]); },
    async add({ reference, refreshMemberships }) {
      calls.push([reference, refreshMemberships]);
      if (reference === '@stop') throw Object.assign(new Error(), { code: 'FAILED_PRECONDITION' });
      return { id: '7' };
    },
  });
  const references = ['@one', 'bad!', '@two', '@club', 't.me/CLUB', '@stop', '@last', '@extra'];
  assert.deepEqual(await importer.run({ references, refreshMemberships: true }),
    { targetIds: ['1', '', '2', '7', '7'], errorCode: 'FAILED_PRECONDITION' });
  assert.deepEqual(calls, [
    ['one', 'two', 'club', 'stop', 'last', 'extra'], ['one', 'two'], ['refresh', true],
    ['@club', false], ['t.me/CLUB', false], ['@stop', false],
  ]);
});

test('single unaffected neighbours of a conflict still use the pending insert', async () => {
  const calls = [];
  const importer = new TargetBatchImporter({
    async insertPending(entries) {
      calls.push(entries.map(entry => entry.value));
      if (entries.length === 3) return { reconcile: [entries[1]] };
      return entries.map(entry => ({ ...entry, id: entry.value }));
    },
    async add({ reference }) { calls.push(reference); return { id: 'known' }; },
  });
  assert.deepEqual(await importer.run({ references: ['@one', '@club', '@two'] }),
    { targetIds: ['one', 'known', 'two'], errorCode: '' });
  assert.deepEqual(calls, [['one', 'club', 'two'], ['one'], '@club', ['two']]);
});

test('a failed batch after a committed prefix is never replayed, and cancellation stops the next segment', async () => {
  const references = ['@club', '@two', '@three'];
  const calls = [];
  const importer = new TargetBatchImporter({
    async insertPending(entries) {
      calls.push(entries.length);
      if (entries.length === references.length) return { reconcile: [entries[0]] };
      throw new Error('commit outcome unknown');
    },
    async add({ reference }) { calls.push(reference); return { id: '7' }; },
  });
  assert.deepEqual(await importer.run({ references }), { targetIds: ['7'], errorCode: 'INTERNAL' });
  assert.deepEqual(calls, [3, '@club', 2]);
  calls.length = 0;
  await assert.rejects(importer.run({ references }, () => calls.includes('@club')), { code: 'CANCELLED' });
  assert.deepEqual(calls, [3, '@club']);
});

const database = {
  skip: !process.env.TEST_DATABASE_URL,
};

async function databaseFor(t) {
  const schema = 'batch_' + randomUUID().replaceAll('-', '');
  const admin = createPool(process.env.TEST_DATABASE_URL);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  return pool;
}

test('one failed target in 100 keeps the unaffected ranges batched', database, async t => {
  const pool = await databaseFor(t);
  let scans = 0, acquisitions = 0;
  const queries = new Map();
  pool.on('acquire', client => {
    acquisitions++;
    if (!queries.has(client)) queries.set(client, t.mock.method(client, 'query'));
  });
  const service = createTargetService({ pool, listSavedSessions: async () => { scans++; return ['reader']; } });
  for (const index of [0, 1, 53, 98, 99]) {
    const references = Array.from({ length: 100 }, (_, i) => '@mixed_' + index + '_' + i);
    const { rows: [failed] } = await pool.query(`INSERT INTO telegram_join_targets (target_kind, target_value, status)
      VALUES ('username', $1, 'failed') RETURNING id`, [references[index].slice(1)]);
    acquisitions = scans = 0;
    for (const query of queries.values()) query.mock.resetCalls();
    const result = await service.addBatch({ references });
    const commands = Array.from(queries.values()).reduce((sum, query) => sum + query.mock.callCount(), 0);
    assert.equal(result.errorCode, '');
    assert.equal(new Set(result.targetIds).size, 100);
    assert.equal(result.targetIds[index], failed.id);
    assert.ok(acquisitions <= 4, 'acquisitions: ' + acquisitions);
    assert.ok(commands <= 16, 'commands: ' + commands);
    assert.equal(scans, 0);
  }
});

test('pending batches commit together, and membership and removal conflicts preserve ordered partial success', database, async t => {
  const pool = await databaseFor(t);
  let acquisitions = 0, scans = 0;
  pool.on('acquire', () => acquisitions++);
  const service = createTargetService({ pool, listSavedSessions: async () => { scans++; return ['reader']; } });
  const references = Array.from({ length: 100 }, (_, i) => '@batch_' + i);
  const batch = await service.addBatch({ references });
  assert.equal(new Set(batch.targetIds).size, 100);
  assert.equal(acquisitions, 1);
  assert.equal(scans, 0);
  assert.deepEqual(await service.addBatch({ references }), { ...batch, duplicateIndexes: references.map((_, i) => i) });
  assert.deepEqual((await service.addBatch({ references: ['t.me/BATCH_0'] })).duplicateIndexes, [0]);
  const cancel = t.mock.fn(() => cancel.mock.callCount() >= 2);
  await assert.rejects(service.addBatch({ references: ['@cancel_a', '@cancel_b'] }, cancel), { code: 'CANCELLED' });
  assert.equal((await pool.query('SELECT count(*) FROM telegram_join_targets')).rows[0].count, '100');

  const chat = { chatId: '-888', kind: 'group', title: 'Club', username: 'Club' };
  await createMembershipStore(pool).replace('reader', '11', [chat]);
  const known = await service.addBatch({ references: ['@club', '@other'] });
  assert.equal(known.errorCode, '');
  const { rows: [row] } = await pool.query('SELECT status FROM telegram_join_targets WHERE id=$1', [known.targetIds[0]]);
  assert.equal(row.status, 'already_member');
  await service.remove({ id: known.targetIds[0] });
  const interrupted = await service.addBatch({ references: ['@first', '@club', '@last'] });
  assert.equal(interrupted.targetIds.length, 1);
  assert.equal(interrupted.errorCode, 'FAILED_PRECONDITION');
  assert.equal((await pool.query("SELECT 1 FROM telegram_join_targets WHERE target_value='last'")).rowCount, 0);
});

test('stored references are marked in original order on both import paths', async () => {
  const importer = new TargetBatchImporter({
    async add() { return { id: '1', existing: true }; },
    async insertPending(entries) {
      return entries.map((entry, i) => ({ ...entry, id: String(i + 1), existing: i === 0 }));
    },
  });
  assert.deepEqual((await importer.run({ references: ['@old'] })).duplicateIndexes, [0]);
  const result = await importer.run({ references: ['@old', 'bad!', '@new', 't.me/OLD'] });
  assert.deepEqual(result.duplicateIndexes, [0, 3]);
});

test('reimporting a joined channel does not reopen it or trigger membership refresh', async () => {
  const commands = createTargetCommands({
    import(reference, run) {
      assert.deepEqual(reference, { kind: 'username', value: 'archive_news' });
      return run({}, {
        id: '42', existing: true, status: 'joined', account: 'reader', chat_id: '-10042',
        target_kind: reference.kind, target_value: reference.value,
      });
    },
  }, { online: assert.fail });
  const result = await commands.importOne({ reference: 't.me/ARCHIVE_NEWS', refreshMemberships: true });
  assert.deepEqual(result, { id: '42', existing: true });
  const target = await commands.add({ reference: '@archive_news' });
  assert.equal(target.status, 'joined');
  assert.equal(Object.hasOwn(target, 'existing'), false);
});
