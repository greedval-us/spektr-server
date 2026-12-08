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
    const message = {
      account: 'watcher-a',
      chatId: '-1001234567890',
      messageId: '123',
      senderId: '9007199254740993',
      sentAt: new Date('2026-01-01T10:00:00.000Z'),
      text: 'Срочно: приём заявок',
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
    await saveMatches(pool, { ...message, text: 'изменено' }, [{ ...phrase, priority: 99 }]);
    const { rows: observations } = await pool.query(
      'SELECT account, chat_id, message_id, sender_id, body, sent_at, priority FROM captured_messages',
    );
    assert.deepEqual(observations, [{
      account: message.account,
      chat_id: message.chatId,
      message_id: message.messageId,
      sender_id: message.senderId,
      body: message.text,
      sent_at: message.sentAt,
      priority: 8,
    }]);
    const snapshots = await pool.query('SELECT kind, value, priority FROM message_matches ORDER BY kind');
    assert.deepEqual(snapshots.rows, [phrase, sender]);

    await saveMatches(pool, { ...message, account: 'watcher-b', senderId: null }, [phrase]);
    await saveMatches(pool, { ...message, chatId: '-1009999999999' }, [phrase]);
    assert.equal((await pool.query('SELECT id FROM captured_messages')).rowCount, 3);
    assert.equal((await pool.query('SELECT captured_message_id FROM message_matches')).rowCount, 4);

    const invalid = { ...phrase, kind: 'unknown' };
    await assert.rejects(saveMatches(pool, { ...message, messageId: '124' }, [phrase, invalid]));
    assert.equal((await pool.query('SELECT id FROM captured_messages')).rowCount, 3);
    assert.equal((await pool.query('SELECT captured_message_id FROM message_matches')).rowCount, 4);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
