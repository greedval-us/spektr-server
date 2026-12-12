import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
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

test('pending batches commit together, and membership and removal conflicts preserve ordered partial success', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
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
  let acquisitions = 0, scans = 0;
  pool.on('acquire', () => acquisitions++);
  const service = createTargetService({ pool, listSavedSessions: async () => { scans++; return ['reader']; } });
  const references = Array.from({ length: 100 }, (_, i) => '@batch_' + i);
  const batch = await service.addBatch({ references });
  assert.equal(new Set(batch.targetIds).size, 100);
  assert.equal(acquisitions, 1);
  assert.equal(scans, 0);
  assert.deepEqual(await service.addBatch({ references }), batch);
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
