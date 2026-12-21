import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { createMatchFeed } from '../src/modules/matches/infrastructure/postgres/match-feed.js';
import { createMatchViews } from '../src/modules/matches/infrastructure/postgres/match-views.js';

test('rejects malformed view batches and capture IDs before querying', async () => {
  const views = createMatchViews({});
  for (const ids of [
    undefined, '1', [1], [null], ['-1'], ['0'], ['01'], ['1e3'], [' 1'], ['9223372036854775808'],
    ['1', ''], Array(101).fill('1'),
  ]) {
    await assert.rejects(views.mark('server-admin', { ids }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(views.unmark('server-admin', { ids }), { code: 'INVALID_ARGUMENT' });
  }
});

test('accepts exactly 100 view IDs and rejects 101 before writing', async () => {
  const writes = [];
  const views = createMatchViews({
    async query(_sql, params) {
      if (params.length === 2) writes.push(params);
      return { rows: [{ count: '0' }] };
    },
  });
  const ids = Array.from({ length: 100 }, (_, i) => String(i + 1));
  assert.deepEqual(await views.mark('reader', { ids }), { count: '0' });
  await assert.rejects(views.mark('reader', { ids: [...ids, '101'] }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(writes, [['reader', ids]]);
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
    await t.test('unread is idempotent, scoped to the viewer and invalidates counts across processes', async () => {
      const otherProcess = createMatchViews(pool);
      assert.deepEqual(await otherProcess.count(reader), { count: '1' });
      assert.deepEqual(await views.unmark(reader, { ids: [first.id, first.id] }), { count: '2' });
      assert.deepEqual(await views.unmark(reader, { ids: [first.id] }), { count: '2' });
      assert.deepEqual(await otherProcess.count(reader), { count: '2' });
      assert.deepEqual(await views.count(otherReader), { count: '0' });
      assert.deepEqual((await feed.list({ unreadOnly: true }, reader)).items.map(row => row.id), [second.id, first.id]);
      assert.deepEqual(await views.mark(reader, { ids: [first.id] }), { count: '1' });
    });
    assert.deepEqual(await views.mark(reader, { ids: [first.id] }), { count: '1' });
    await pool.query('DELETE FROM captured_messages WHERE id = $1', [first.id]);
    assert.deepEqual(await views.mark(reader, { ids: [first.id] }), { count: '1' });
    assert.deepEqual((await pool.query('SELECT viewer, captured_message_id FROM match_views')).rows,
      [{ viewer: otherReader, captured_message_id: second.id }]);
    // Model pre-upgrade captures with their original flags and references.
    for (const [messageId, details] of [
      ['40', { protectedContent: true }], ['41', { ttlSeconds: 60 }], ['42', { media: { ttlSeconds: 10 } }],
      ['43', { discussion: { channelId: '-10099', postId: '40' } }],
      ['44', { discussion: { discussionChatId: '-10099', rootId: '41' } }],
    ]) {
      const result = await pool.query(`INSERT INTO captured_messages (account, chat_id, message_id, body, sent_at, message_details)
        VALUES ('archive', -10099, $1, 'sensitive', now(), $2) RETURNING id`, [messageId, details]);
      await pool.query(`INSERT INTO message_matches (captured_message_id, kind, value, priority, collection_name)
        VALUES ($1, 'phrase', 'sensitive', 1, 'hidden-only')`, [result.rows[0].id]);
    }
    const oldIds = (await pool.query("SELECT id FROM captured_messages WHERE account = 'archive'")).rows.map(row => row.id);
    assert.deepEqual(await views.count(reader), { count: '1' });
    assert.deepEqual(await views.mark(reader, { ids: oldIds }), { count: '1' });
    assert.deepEqual((await pool.query('SELECT 1 FROM match_views WHERE captured_message_id = ANY($1::bigint[])', [oldIds])).rows, []);
    assert.deepEqual(await feed.list({ search: 'sensitive' }), { items: [], collections: [], nextBeforeId: '' });
    await t.test('a newly restricted source invalidates previously counted replies across readers', async () => {
      const otherProcess = createMatchViews(pool);
      assert.deepEqual(await otherProcess.count(reader), { count: '1' });
      const visible = { ...message, account: 'archive', chatId: '-10099', messageId: '50',
        details: { reply: { messageId: '49' } } };
      await saveMatches(pool, visible, reasons);
      assert.deepEqual(await views.count(reader), { count: '2' });
      await pool.query(`INSERT INTO captured_messages(account,chat_id,message_id,body,sent_at,message_details)
        VALUES ('archive', -10099, 49, 'protected', now(), '{"ttlSeconds":10}')`);
      assert.deepEqual(await views.count(reader), { count: '1' });
      await pool.query(`UPDATE captured_messages SET message_details = '{}' WHERE message_id = 49`);
      assert.deepEqual(await views.count(reader), { count: '2' });
      assert.deepEqual(await otherProcess.count(reader), { count: '2' });
      const id = (await feed.list({}, reader)).items[0].id;
      assert.deepEqual(await otherProcess.mark(reader, { ids: [id, id] }), { count: '1' });
      assert.deepEqual(await views.count(reader), { count: '1' });
      assert.deepEqual(await views.count(otherReader), { count: '1' });
    });
    await t.test('a late first match under the cached watermark and a marked suffix both count exactly once', async () => {
      await pool.query(`INSERT INTO message_matches(captured_message_id,kind,value,priority)
        VALUES ($1, 'phrase', 'late match', 1)`, [unmatched.id]);
      assert.deepEqual(await views.count(reader), { count: '2' });
      await saveMatches(pool, { ...message, messageId: '51' }, reasons);
      const newest = (await feed.list({}, reader)).items[0].id;
      assert.deepEqual(await views.mark(reader, { ids: [newest, unmatched.id] }), { count: '1' });
      assert.deepEqual(await views.count(reader), { count: '1' });
      assert.deepEqual(await views.count(otherReader), { count: '3' });
    });
    await t.test('moving a reason beyond the cached watermark invalidates the old prefix and advances the tail', async () => {
      const { rows: [destination] } = await pool.query(`
        INSERT INTO captured_messages(account, chat_id, message_id, body, sent_at)
        VALUES ('first', -8, 90, 'New destination', now()) RETURNING id`);
      await pool.query('UPDATE message_matches SET captured_message_id = $1 WHERE captured_message_id = $2',
        [destination.id, unmatched.id]);
      assert.deepEqual(await views.count(reader), { count: '2' });
      assert.deepEqual(await views.count(otherReader), { count: '3' });
    });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
