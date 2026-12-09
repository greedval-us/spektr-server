import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { createMatchFeed } from '../src/db/match-feed.js';
import { createMatchViews } from '../src/db/match-views.js';

test('rejects malformed view batches and capture IDs before querying', async () => {
  const views = createMatchViews({});
  for (const ids of [
    undefined, '1', [1], [null], ['-1'], ['0'], ['01'], ['1e3'], [' 1'], ['9223372036854775808'],
    ['1', ''], Array(101).fill('1'),
  ]) {
    await assert.rejects(views.mark('server-admin', { ids }), { code: 'INVALID_ARGUMENT' });
  }
});

test('counts unseen captures per viewer and marks only delivered capture IDs', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the PostgreSQL match views test',
}, async t => {
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  t.after(() => admin.end());
  await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());
  try {
    await migrate(pool);
    const feed = createMatchFeed(pool);
    const views = createMatchViews(pool);
    const reader = 'a'.repeat(64);
    const otherReader = 'b'.repeat(64);
    assert.deepEqual(await views.count(reader), { count: '0' });
    await pool.query('ALTER TABLE captured_messages ALTER COLUMN id RESTART WITH 9007199254740993');
    const message = { account: 'first', chatId: '-8', messageId: '7', text: 'Morning news', sentAt: new Date() };
    const reasons = [{ kind: 'phrase', value: 'morning', priority: 2 }, { kind: 'phrase', value: 'news', priority: 3 }];
    // Legacy snapshots have no catalog IDs. The same Telegram message on another
    // account is a separate capture, while repeated reasons belong to one capture.
    await saveMatches(pool, message, reasons);
    await saveMatches(pool, { ...message, account: 'second' }, reasons);
    const { rows: [unmatched] } = await pool.query(`
      INSERT INTO captured_messages (account, chat_id, message_id, body, sent_at)
      VALUES ('first', -8, 8, 'No reasons', now()) RETURNING id`);
    const initial = await feed.list({}, reader);
    const [second, first] = initial.items;
    assert.deepEqual(initial.items.map(item => item.viewed), [false, false]);
    assert.deepEqual(await views.count(reader), { count: '2' });
    assert.deepEqual(await views.mark(reader, { ids: [] }), { count: '2' });
    assert.deepEqual(await views.mark(reader, { ids: [first.id, first.id, unmatched.id, '9223372036854775807'] }), { count: '1' });
    assert.deepEqual(await pool.query('SELECT captured_message_id FROM match_views').then(r => r.rows),
      [{ captured_message_id: first.id }]);
    await saveMatches(pool, message, [...reasons, { kind: 'phrase', value: 'additional', priority: 4 }]);
    assert.deepEqual((await feed.list({}, reader)).items.map(item => item.viewed), [false, true]);
    assert.deepEqual((await feed.list({}, otherReader)).items.map(item => item.viewed), [false, false]);
    assert.deepEqual(await views.count('server-admin'), { count: '2' });
    const marks = await Promise.all([
      views.mark(otherReader, { ids: [first.id, second.id] }),
      views.mark(otherReader, { ids: [second.id, first.id] }),
    ]);
    assert.deepEqual(marks, [{ count: '0' }, { count: '0' }]);
    assert.deepEqual(await views.mark(reader, { ids: [first.id] }), { count: '1' });
    await pool.query('DELETE FROM captured_messages WHERE id = $1', [first.id]);
    assert.deepEqual(await views.mark(reader, { ids: [first.id] }), { count: '1' });
    assert.deepEqual((await pool.query('SELECT viewer, captured_message_id FROM match_views')).rows,
      [{ viewer: otherReader, captured_message_id: second.id }]);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
