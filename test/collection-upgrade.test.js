import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { transaction } from '../src/db/pool.js';
import { dialogRange, historyKey } from '../src/modules/matches/domain/history-position.ts';
import { createHistoryStore } from '../src/modules/matches/infrastructure/postgres/history-store.ts';
import { createDiscussionStore } from '../src/modules/matches/infrastructure/postgres/discussion-store.js';

const userId = '9007199254740993';
const key = { userId, channelId: '-1000000000101', groupId: '-1000000000500' };
const thread = { ...key, postId: 87 };
const start = 1700000000;

async function installPreviousSchema(pool) {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name) && name < '056_').sort();
  assert.equal(names.at(-1), '055_match_sender.sql');
  await transaction(pool, async client => {
    await client.query('CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of names) {
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [name]);
    }
  });
}

async function seedPositions(pool) {
  await pool.query(`
    INSERT INTO telegram_history_starts (telegram_user_id, started_at, last_history_chat, last_discussion_id)
      VALUES (${userId}, to_timestamp(${start}), -42, ${key.channelId});
    INSERT INTO telegram_history_cursors (telegram_user_id, chat_id, topic_id, cursor)
      VALUES (${userId}, -42, 0, 901), (${userId}, -43, 1, 702), (${userId}, -43, 51, 804);
    INSERT INTO telegram_membership_snapshots VALUES ('reader', ${userId}, now());
    INSERT INTO telegram_memberships (account, chat_id, title, username, kind, monitoring_started_at)
      VALUES ('reader', -42, 'Group', '', 'group', to_timestamp(${start + 2}));
    INSERT INTO telegram_discussion_cursors
      (telegram_user_id, channel_id, group_id, cursor, started_at, rotation_offset, last_thread_id)
      VALUES (${userId}, ${key.channelId}, ${key.groupId}, 450, to_timestamp(${start + 3}), 99, 87),
             (71423, ${key.channelId}, ${key.groupId}, 0, to_timestamp(${start + 5}), 0, NULL);
    INSERT INTO telegram_discussion_threads (telegram_user_id, channel_id, group_id, post_id, cursor)
      VALUES (${userId}, ${key.channelId}, ${key.groupId}, 87, 321),
             (${userId}, ${key.channelId}, ${key.groupId}, 89, 399);
    INSERT INTO telegram_deferred_replies (telegram_user_id, chat_id, message_id, attempts, edit_pts)
      VALUES (${userId}, ${key.groupId}, 411, 2, 777);
  `);
}

async function snapshot(pool) {
  const tables = ['telegram_history_starts', 'telegram_history_cursors', 'telegram_memberships',
    'telegram_discussion_cursors', 'telegram_discussion_threads', 'telegram_deferred_replies'];
  return Promise.all(tables.map(async name => (await pool.query(`
    SELECT to_jsonb(t) - 'recent_floor' - 'recent_top' - 'recent_before' AS data
    FROM ${name} t ORDER BY 1`)).rows));
}

test('055 to 056 preserves collection positions, resumes and survives a second startup', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the upgrade test',
}, async t => {
  const schema = 'upgrade_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  await installPreviousSchema(pool);
  await seedPositions(pool);
  const previous = await snapshot(pool);
  await migrate(pool);
  assert.deepEqual(await snapshot(pool), previous);
  const history = createHistoryStore(pool);
  const state = await history.snapshot('reader', userId, start + 999);
  assert.equal(state.startedAt, start);
  assert.equal(state.starts.get('-42'), start + 2);
  assert.equal(state.lastHistoryChat, '-42');
  assert.equal(state.lastDiscussionId, key.channelId);
  const inbox = { topMessage: 902, readInboxMaxId: 902, unreadCount: 0 };
  assert.deepEqual(dialogRange(inbox, historyKey('-42'), state), { cursor: 901, top: 902 });
  assert.equal(state.cursors.get(historyKey('-43', 1)), 702);
  assert.equal(state.cursors.get(historyKey('-43', 51)), 804);

  const store = createDiscussionStore(pool);
  const original = { cursor: 450, startedAt: start + 3, offsetId: 99 };
  assert.deepEqual(await store.open(key, start + 999), original);
  assert.equal(await store.threadPosition(key), 87);
  assert.deepEqual(await store.threadCursors({ ...key, postIds: [87, 89] }), new Map([[87, 321], [89, 399]]));
  const recent = { floor: 450, top: 990, before: 691 };
  await store.saveRecent(key, recent);
  assert.deepEqual(await snapshot(pool), previous);

  await history.advance(userId, '-42', 0, 902);
  await store.advance({ ...key, cursor: 451 });
  await store.advanceThread({ ...thread, cursor: 322 });
  const resumed = await snapshot(pool);
  await migrate(pool);
  assert.deepEqual(await snapshot(pool), resumed);
  const reopened = createDiscussionStore(pool);
  assert.deepEqual(await reopened.open(key), { ...original, cursor: 451, recent });
  assert.deepEqual(await reopened.open({ ...key, userId: '71423' }), { cursor: 0, startedAt: start + 5, offsetId: 0 });
  assert.equal((await reopened.threadCursors({ ...key, postIds: [87] })).get(87), 322);
  const next = await createHistoryStore(pool).snapshot('reader', userId, start + 999);
  assert.equal(next.cursors.get(historyKey('-42')), 902);
});
