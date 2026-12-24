import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createDiscussionStore } from '../src/modules/matches/infrastructure/postgres/discussion-store.js';
import { createPool, migrate, saveMatches } from '../src/db/index.js';

test('PostgreSQL persists discussion cursors and enriches previous captures', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the discussion storage test',
}, async t => {
  const schema = 'discussion_test_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  t.after(() => admin.end());
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  try {
    await migrate(pool);
    const key = { userId: '9007199254740993', channelId: '-1000000000101', groupId: '-1000000000500' };
    await t.test('a recent gap survives restart separately from the chronological position', async () => {
      const id = { ...key, userId: '5414' };
      const store = createDiscussionStore(pool);
      await store.open(id, 100);
      await store.advance({ ...id, cursor: 20 });
      const recent = { floor: 100, top: 800, before: 502 };
      await store.saveRecent(id, recent);
      await store.saveRecent(id, { ...recent, before: 700 });
      await store.saveRecent(id, { floor: 100, top: 600, before: 401 });
      const state = await createDiscussionStore(pool).open(id);
      assert.equal(state.cursor, 20);
      assert.deepEqual(state.recent, recent);
    });
    await t.test('restart retains the initial monitoring date, post rotation and highest thread cursor', async () => {
      const other = { ...key, userId: '71423' };
      const thread = { ...other, postId: 861 };
      const store = createDiscussionStore(pool);
      const initial = 1700000000;
      assert.equal((await store.open(other, initial)).startedAt, initial);
      await store.setRotation({ ...other, offsetId: 18 });
      await Promise.all([41, 52, 40].map(cursor => store.advanceThread({ ...thread, cursor })));
      const reopened = createDiscussionStore(pool);
      const state = await reopened.open(other, initial + 100);
      assert.equal(state.startedAt, initial);
      assert.equal(state.offsetId, 18);
      const positions = await reopened.threadCursors({ ...other, postIds: [thread.postId, 862] });
      assert.equal(positions.get(thread.postId), 52);
      assert.equal(positions.has(862), false);
      await reopened.setRotation({ ...other, offsetId: 0 });
      assert.equal((await reopened.open(other)).offsetId, 0);
    });
    await t.test('cursor survives reopen, stale workers and changes of channel, group or identity', async () => {
      const store = createDiscussionStore(pool);
      const [first, other] = await Promise.all([store.open(key), store.open(key)]);
      assert.deepEqual(first, other);
      assert.equal(first.cursor, 0);
      assert.ok(Number.isInteger(first.startedAt) && first.startedAt > 0);
      const initial = await pool.query('SELECT started_at FROM telegram_discussion_cursors WHERE telegram_user_id = $1', [key.userId]);
      assert.equal(first.startedAt, Math.floor(initial.rows[0].started_at.getTime() / 1000));
      // Simulate a cursor first opened on a previous day without a wall-clock wait.
      await pool.query("UPDATE telegram_discussion_cursors SET started_at = '2026-01-02T00:00:00Z'");
      await Promise.all([18, 40, 25].map(cursor => store.advance({ ...key, cursor })));
      await store.advance({ ...key, cursor: 5 });
      assert.deepEqual(await createDiscussionStore(pool).open(key), {
        cursor: 40, offsetId: 0, startedAt: Date.parse('2026-01-02T00:00:00Z') / 1000,
      });
      for (const change of [{ userId: '9007199254740992' }, { channelId: '-1000000000102' }, { groupId: '-1000000000501' }]) {
        assert.equal((await store.open({ ...key, ...change })).cursor, 0);
      }
    });

    await t.test('verified replay adds only discussion to a capture, even after the rule was disabled', async () => {
      const details = { version: 1, chat: { title: 'First title' } };
      const discussion = { channelId: key.channelId, groupId: key.groupId, rootId: '8', postId: '4' };
      const message = { account: 'reader', chatId: key.groupId, messageId: '11', senderId: key.userId,
        sentAt: new Date('2026-01-02T10:00:00Z'), text: 'Initial text', details };
      const rule = { kind: 'phrase', value: 'text', priority: 4, ruleId: '50', matchedText: 'text', comment: 'Initial rule' };
      const replay = { ...message, text: 'Edited text', details: { chat: { title: 'New title' }, discussion } };
      await saveMatches(pool, replay, []);
      assert.equal((await pool.query('SELECT id FROM captured_messages')).rowCount, 0);
      for (const [id, matches] of [['11', []], ['12', [{ ...rule, priority: 99, comment: 'Edited rule' }]]]) {
        await saveMatches(pool, { ...message, messageId: id }, [rule]);
        await Promise.all([
          saveMatches(pool, { ...message, messageId: id }, [rule]),
          saveMatches(pool, { ...replay, messageId: id }, matches),
        ]);
        const result = await pool.query(`
          SELECT c.body, c.message_details, c.priority, m.comment, m.rule_id
          FROM captured_messages c JOIN message_matches m ON m.captured_message_id = c.id
          WHERE c.message_id = $1`, [id]);
        assert.deepEqual(result.rows, [{ body: message.text, message_details: { ...details, discussion },
          priority: rule.priority, comment: rule.comment, rule_id: rule.ruleId }]);
      }
      await saveMatches(pool, { ...message, details: null, messageId: '13' }, [rule]);
      await saveMatches(pool, { ...replay, messageId: '13' }, []);
      const legacy = await pool.query('SELECT message_details FROM captured_messages WHERE message_id = 13');
      assert.deepEqual(legacy.rows[0].message_details, { discussion });
    });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  }
});
