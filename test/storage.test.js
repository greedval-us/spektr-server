import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate, saveMatches } from '../src/db/index.js';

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
