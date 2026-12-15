import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { createMatchWriter } from '../src/modules/matches/infrastructure/postgres/messages.js';
import { CollectionPressure, WriteLoad } from '../src/modules/matches/application/write-load.ts';
import { createMonitoring } from '../src/modules/monitoring/service.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { LocalEditJournal } from '../src/modules/matches/infrastructure/local/edit-journal.ts';
import { RecoverableReplies } from '../src/modules/matches/application/recoverable-replies.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('PostgreSQL stores matched observations atomically across concurrent deliveries', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL integration test',
}, async t => {
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  t.after(() => admin.end());
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());
  try {
    await Promise.all([migrate(pool), migrate(pool)]);
    await migrate(pool);
    const details = {
      version: 1,
      chat: { id: '-1001234567890', kind: 'supergroup', title: 'Новости района', username: 'local_news' },
      author: { id: '9007199254740993', kind: 'user', username: 'reporter' },
    };
    const message = {
      account: 'watcher-a',
      chatId: '-1001234567890',
      messageId: '123',
      senderId: '9007199254740993',
      sentAt: new Date('2026-01-01T10:00:00.000Z'),
      text: 'Срочно: приём заявок',
      details,
    };
    const phrase = { kind: 'phrase', value: 'срочно', priority: 2 };
    const sender = { kind: 'sender', value: message.senderId, priority: 8 };

    await saveMatches(pool, message, []);
    assert.equal((await pool.query('SELECT id FROM captured_messages')).rowCount, 0);

    await Promise.all([
      saveMatches(pool, message, [phrase, phrase]),
      saveMatches(pool, message, [sender]),
      saveMatches(pool, message, [phrase, sender]),
    ]);
    await saveMatches(pool, {
      ...message,
      text: 'изменено',
      details: { ...details, chat: { ...details.chat, title: 'Новое название' } },
    }, [{ ...phrase, priority: 99 }, { ...phrase, ruleId: '40', value: 'изменено', matchedText: 'изменено', priority: 98 }]);
    // A new rule ID used to add an unrelated reason to the old body, raising its priority.
    await saveMatches(pool, { ...message, senderId: '7' }, [{ ...sender, ruleId: '7', value: '7', priority: 97 }]);
    const { rows: observations } = await pool.query(
      'SELECT account, chat_id, message_id, sender_id, body, sent_at, priority, message_details FROM captured_messages',
    );
    assert.deepEqual(observations, [{
      account: message.account,
      chat_id: message.chatId,
      message_id: message.messageId,
      sender_id: message.senderId,
      body: message.text,
      sent_at: message.sentAt,
      priority: 8,
      message_details: details,
    }]);
    const snapshots = await pool.query('SELECT kind, value, priority FROM message_matches ORDER BY kind');
    assert.deepEqual(snapshots.rows, [phrase, sender]);

    const legacyMessage = {
      account: 'watcher-b',
      chatId: message.chatId,
      messageId: message.messageId,
      senderId: null,
      sentAt: message.sentAt,
      text: message.text,
    };
    await saveMatches(pool, legacyMessage, [phrase]);
    await saveMatches(pool, { ...legacyMessage, details }, [phrase]);
    const legacy = await pool.query("SELECT message_details FROM captured_messages WHERE account = 'watcher-b'");
    assert.deepEqual(legacy.rows, [{ message_details: null }]);
    await saveMatches(pool, { ...message, chatId: '-1009999999999', details: null }, [phrase]);
    assert.equal((await pool.query('SELECT id FROM captured_messages')).rowCount, 3);
    assert.equal((await pool.query('SELECT captured_message_id FROM message_matches')).rowCount, 4);

    const invalid = { ...phrase, kind: 'unknown' };
    await assert.rejects(saveMatches(pool, { ...message, messageId: '124' }, [phrase, invalid]));
    await assert.rejects(saveMatches(pool, { ...message, messageId: '125', details: '{"version":1}' }, [phrase]), {
      code: '23514',
    });
    assert.equal((await pool.query('SELECT id FROM captured_messages')).rowCount, 3);
    assert.equal((await pool.query('SELECT captured_message_id FROM message_matches')).rowCount, 4);

    const sameText = { ...phrase, value: 'Срочно', matchedText: 'Срочно' };
    const first = { ...sameText, ruleId: '1', collectionId: '7', collectionName: 'Заявки', comment: 'Первая причина' };
    const second = { ...sameText, ruleId: '2', collectionId: '8', collectionName: 'Новости', comment: 'Вторая причина', priority: 12 };
    const repeated = { ...message, messageId: '126' };
    await Promise.all([saveMatches(pool, repeated, [first, second, second]), saveMatches(pool, repeated, [second])]);
    const distinct = await pool.query(`
      SELECT m.kind, m.value, m.priority, m.rule_id AS "ruleId", m.comment, m.collection_id AS "collectionId",
             m.collection_name AS "collectionName", m.matched_text AS "matchedText"
      FROM message_matches m JOIN captured_messages c ON m.captured_message_id = c.id
      WHERE c.message_id = 126 ORDER BY m.rule_id
    `);
    assert.deepEqual(distinct.rows, [first, second]);

    const save = createMatchWriter(pool);
    await t.test('64 concurrent captures commit in two batches with their own reasons, priorities and alerts', async () => {
      const messages = Array.from({ length: 64 }, (_, i) => ({ ...message, account: i % 2 ? 'batch-b' : 'batch-a',
        messageId: String(1000 + Math.floor(i / 2)), text: 'value ' + i }));
      await Promise.all(messages.map((row, i) => {
        const rule = { ...first, matchedText: row.text, priority: i + 1 };
        return save(row, [rule, rule]);
      }));
      const { rows } = await pool.query(`
        SELECT c.xmin::text AS tx, c.account, c.message_id, c.sender_id, c.body, c.priority, m.matched_text
        FROM captured_messages c JOIN message_matches m ON m.captured_message_id=c.id
        JOIN workspace_alerts a ON a.capture_id=c.id WHERE c.account LIKE 'batch-%' ORDER BY a.id`);
      assert.equal(new Set(rows.map(row => row.tx)).size, 2);
      assert.deepEqual(rows.map(({ tx, ...row }) => row), messages.map((row, i) => ({
        account: row.account, message_id: row.messageId, sender_id: message.senderId, body: row.text,
        priority: i + 1, matched_text: row.text,
      })));
    });

    await t.test('equal-second edits, stale history and discussion enrichment preserve the first evidence', async () => {
      const original = { ...message, account: 'versions' };
      const editedAt = '2026-01-01T11:00:00.000Z';
      const edit = (editPts, text, reasons) => save({ ...original, text, liveEdit: true,
        details: { editedAt, editPts } }, reasons);
      const discussion = { channelId: '-10033', rootId: '5', postId: '9', discussionChatId: message.chatId };
      await Promise.all([save(original, [phrase]), edit(11, 'version 11', [first]), edit(13, 'removed', []),
        edit(12, 'stale', [second]), edit(14, 'latest', [second]),
        save({ ...original, details: { discussion } }, []), save(original, [phrase])]);
      const { rows } = await pool.query(`
        SELECT c.body, c.message_details->>'editPts' AS pts, c.message_details->'discussion' AS discussion,
          c.priority, o.body AS original, m.rule_id, (SELECT count(*) FROM workspace_alerts WHERE capture_id=c.id) AS alerts
        FROM captured_messages c JOIN match_originals o ON o.capture_id=c.id
        JOIN message_matches m ON m.captured_message_id=c.id WHERE account='versions'`);
      assert.deepEqual(rows, [{ body: 'latest', pts: '14', discussion, priority: second.priority,
        original: message.text, rule_id: second.ruleId, alerts: '1' }]);
    });

    await t.test('one malformed observation rolls back without losing its neighbours or publishing a false alert', async () => {
      const write = (id, rules, details) => save({ ...message, account: 'isolated', messageId: String(id), details }, rules);
      const result = await Promise.allSettled([write(1, [first]), write(2, [invalid]), write(3, [second]),
        write(4, [first], { protectedContent: true }), write(5, [first], { media: { ttlSeconds: 1 } })]);
      assert.deepEqual(result.map(row => row.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
      assert.equal(result[1].reason.code, '23514');
      const { rows } = await pool.query(`SELECT c.message_id, a.event FROM captured_messages c
        LEFT JOIN workspace_alerts a ON a.capture_id=c.id WHERE c.account='isolated' ORDER BY c.message_id`);
      assert.deepEqual(rows, [{ message_id: '1', event: 'match' }, { message_id: '3', event: 'match' }]);
    });

    await t.test('monitoring reports queued writes during a burst and confirmed rows after recovery', async () => {
      const captures = new WriteLoad({ rows: 96 });
      const replies = new WriteLoad({ rows: 512 });
      const pressure = new CollectionPressure(captures, replies);
      const store = { list: async () => [] };
      const monitor = createMonitoring(store, {}, {}, () => true, undefined, pressure);
      const write = createMatchWriter(pool, captures);
      const pending = Array.from({ length: 256 }, (_, i) =>
        write({ ...message, account: 'pressure', messageId: String(i + 1) }, [first]));
      const before = await monitor.list('no sources', 0);
      assert.equal(before.writes.captures.pendingRows, 96);
      assert.ok(before.writes.captures.pendingBytes > 0);
      assert.equal(before.writes.captures.paused, true);
      assert.equal(before.writes.replies.paused, false);
      await Promise.all(pending);
      const { writes } = await monitor.list('', 0);
      assert.equal(writes.captures.committedRows, 256);
      assert.equal(writes.captures.batches, 8);
      assert.equal(writes.captures.pendingRows, 0);
      assert.equal(writes.captures.pendingBytes, 0);
      assert.equal(pressure.paused, false);
      const result = await pool.query("SELECT count(*) FROM captured_messages WHERE account='pressure'");
      assert.equal(result.rows[0].count, '256');
    });

    await t.test('deferred bursts batch distinct identities and protect revised edits from stale completion', async () => {
      const deferred = new DeferredReplies(pool);
      const item = { chatId: '-11', messageId: 1 };
      await deferred.enqueue('41', item);
      const [stale] = await deferred.due('41');
      await Promise.all([deferred.enqueue('41', { ...item, edited: true, editPts: 51 }),
        deferred.enqueue('41', { ...item, edited: true, editPts: 50 }), deferred.enqueue('42', item),
        ...Array.from({ length: 127 }, (_, index) => deferred.enqueue('41', { ...item, messageId: index + 2 }))]);
      await deferred.settle('41', stale, true);
      const { rows } = await pool.query(`SELECT count(*) AS total, count(DISTINCT xmin::text) AS transactions,
        max(edit_pts) AS pts FROM telegram_deferred_replies`);
      assert.deepEqual(rows, [{ total: '129', transactions: '2', pts: 51 }]);
      const [other] = await deferred.due('42');
      assert.equal(other.edited, undefined);
    });

    await t.test('recovery transfers a bounded page to PostgreSQL and protects a later revision from an old settlement', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'spektr-pg-edits-'));
      const journal = new LocalEditJournal(dir);
      const queue = new RecoverableReplies(new DeferredReplies(pool), journal, 128);
      try {
        await journal.open();
        const user = '9007199254740993';
        const item = { chatId: '-42', messageId: 1, edited: true, editPts: 200 };
        await Promise.all(Array.from({ length: 140 }, (_, i) => queue.enqueue(user, { ...item, messageId: i + 1 })));
        const [first] = await queue.due(user);
        assert.equal(first.editPts, 200);
        assert.equal((await journal.pending(user, 128)).length, 12);
        const count = await pool.query('SELECT count(*) FROM telegram_deferred_replies WHERE telegram_user_id=$1', [user]);
        assert.equal(count.rows[0].count, '128');
        // Simulate losing the local acknowledgement after PostgreSQL committed.
        await queue.settle(user, first, false);
        await queue.enqueue(user, { ...item, messageId: first.messageId });
        await queue.due(user);
        const check = await pool.query(`SELECT revision::text, attempts FROM telegram_deferred_replies
          WHERE telegram_user_id=$1 AND message_id=$2`, [user, first.messageId]);
        assert.deepEqual(check.rows, [{ revision: first.revision, attempts: 1 }]);
        await queue.enqueue(user, { ...item, messageId: first.messageId, editPts: 201 });
        await queue.due(user);
        await queue.settle(user, first, true);
        const result = await pool.query('SELECT count(*), max(edit_pts) AS pts FROM telegram_deferred_replies WHERE telegram_user_id=$1', [user]);
        assert.deepEqual(result.rows, [{ count: '140', pts: 201 }]);
        assert.deepEqual(await journal.pending(user, 128), []);
      } finally {
        await journal.close();
        await rm(dir, { recursive: true, force: true, maxRetries: 4 });
      }
    });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});

test('storage ignores restricted DTOs before inserting or enriching a capture', async () => {
  for (const details of [{ ttlSeconds: 10 }, { media: { ttlSeconds: 10 } }, { protectedContent: true }]) {
    const message = { details: { ...details, discussion: { postId: '7' } } };
    await saveMatches({}, message, []);
    await saveMatches({}, message, [{ kind: 'phrase', value: 'word', priority: 1 }]);
  }
});
