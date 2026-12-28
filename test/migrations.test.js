import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { PostgresSources } from '../src/modules/monitoring/postgres.ts';
import { SourceModes, createMonitoring } from '../src/modules/monitoring/service.ts';
import { createHistoryStore } from '../src/modules/matches/infrastructure/postgres/history-store.ts';
import { loadStoredRules, readRuleRevision } from '../src/modules/rules/infrastructure/postgres/rules.js';
import { compileRules } from '../src/modules/rules/domain/index.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('PostgreSQL creates the monitoring schema in an empty database', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL migration test',
}, async t => {
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  t.after(() => admin.end());
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());

  try {
    await migrate(pool);
    await migrate(pool);
    assert.equal(await loadStoredRules(pool), null);
    assert.equal(await readRuleRevision(pool), null);

    const logs = await pool.query(`
      INSERT INTO server_logs (level, event, message, account)
      VALUES ('info', 'chat.join', 'Вступление выполнено', 'reader')
      RETURNING context, created_at
    `);
    assert.deepEqual(logs.rows[0].context, {});
    assert.ok(logs.rows[0].created_at instanceof Date);

    const accounts = await pool.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id)
      VALUES ('reader', 101), ('reader-b', 102)
      RETURNING accepts_joins
    `);
    assert.deepEqual(accounts.rows, [{ accepts_joins: false }, { accepts_joins: false }]);
    await assert.rejects(pool.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id) VALUES ('reader-c', 101)
    `), { code: '23505' });

    const targets = await pool.query(`
      INSERT INTO telegram_join_targets (target_kind, target_value)
      VALUES ('username', 'public_group'), ('invite_hash', 'Ab_c-123'), ('invite_hash', 'ab_c-123')
      RETURNING account, chat_id, status
    `);
    assert.deepEqual(targets.rows, Array.from({ length: 3 }, () => ({ account: null, chat_id: null, status: 'pending' })));
    await assert.rejects(pool.query(`
      UPDATE telegram_join_targets SET status = 'awaiting_approval' WHERE target_kind = 'username'
    `), { code: '23514' });
    const history = createHistoryStore(pool);
    await pool.query(`UPDATE telegram_join_targets SET account = 'reader', chat_id = -1001234567890,
      status = 'failed' WHERE target_kind = 'username'`);
    await pool.query(`INSERT INTO telegram_membership_snapshots(account,telegram_user_id,synced_at) VALUES ('reader',101,now());
      INSERT INTO telegram_memberships(account,chat_id,title,username,kind) VALUES ('reader',-123,'Source','','channel')`);
    const store = new PostgresSources(pool);
    const modes = new SourceModes(store);
    const wake = [];
    const monitoring = createMonitoring(store, modes, { healthFor: () => ({ reading: () => 'current',
      checkedAt: () => '', commentsState: () => 'lagging' }), requestCheck: (...args) => wake.push(args) }, () => true);
    const command = { accountName: 'reader', userId: '101', chatId: '-123', revision: '0', action: 'comments' };
    await monitoring.control(command);
    await assert.rejects(monitoring.control(command), { code: 'ABORTED' });
    await assert.rejects(monitoring.control({ ...command, userId: '102' }), { code: 'ABORTED' });
    const message = { account: 'reader', chatId: '-123', details: { sessionUserId: '101' } };
    assert.equal(modes.allows(message), false);
    message.details.discussion = { channelId: '-123' };
    assert.equal(modes.allows(message), true);
    const item = { chatId: '-123', messageId: 7 };
    await history.deferred.enqueue('101', item);
    await history.deferred.enqueue('101', item);
    const [first] = await history.deferred.due('101');
    await history.deferred.enqueue('101', { ...item, edited: true, editPts: 23 });
    await history.deferred.enqueue('101', { ...item, edited: true, editPts: 22 });
    await history.deferred.settle('101', first, true);
    const [edited] = await history.deferred.due('101');
    assert.equal(edited.edited, true);
    assert.equal(edited.editPts, 23);
    assert.notEqual(edited.revision, first.revision);
    assert.deepEqual(await history.deferred.due('102'), []);
    await history.deferred.settle('101', edited, 'transient');
    const { rows: [retry] } = await pool.query(`SELECT attempts, retry_at > now() AS postponed
      FROM telegram_deferred_replies WHERE telegram_user_id=101 AND revision=$1`, [edited.revision]);
    assert.deepEqual(retry, { attempts: 0, postponed: true });
    for (let i = 0; i < 8; i++) await history.deferred.settle('101', edited, false);
    const report = await monitoring.list('Source', 0);
    assert.equal(report.incomplete, 1);
    assert.equal(report.sources[0].historyCursor, '');
    assert.equal(report.exhausted, 0);
    assert.equal(report.sources[0].reviewWaitReplies, 1);
    const members = new Set(['-123']);
    assert.deepEqual(await history.deferred.due('101', undefined, members, members), []);
    await pool.query("UPDATE telegram_deferred_replies SET checked_at=now()-interval '25 hours' WHERE revision=$1", [edited.revision]);
    const [review] = await history.deferred.due('101', undefined, members, members);
    await history.deferred.settle('101',review,false);
    assert.equal((await monitoring.list('Source',0)).exhausted, 1);
    assert.equal(report.delayed, 1);
    assert.equal(report.sources[0].mode, 'comments');
    await monitoring.control({ ...command, revision: report.sources[0].revision, action: 'retry' });
    const [manual] = await history.deferred.due('101');
    assert.notEqual(manual.revision, edited.revision);
    assert.equal(wake.length, 2);
    await history.deferred.settle('101', manual, true);
    await history.deferred.enqueue('101', { chatId: '-123', messageId: 8 });
    const [outside] = await history.deferred.due('101');
    await history.deferred.settle('101', outside, 'before_join');
    assert.equal((await pool.query('SELECT 1 FROM telegram_deferred_replies WHERE revision=$1', [outside.revision])).rowCount, 0);
    assert.equal((await monitoring.list('', 0)).pending, 0);
    await t.test('unreachable chats cannot crowd out members or previews and resume when visible', async () => {
      const queue = history.deferred;
      for (let i = 1; i <= 15; i++) await queue.enqueue('401', { chatId: '-40', messageId: i });
      await queue.enqueue('401', { chatId: '-41', messageId: 16 });
      await queue.enqueue('401', { chatId: '-42', messageId: 17 });
      const visible = await queue.due('401', new Set(['-42']), new Set(['-41']), new Set(['-41', '-42']));
      assert.deepEqual(visible.map(row => row.messageId), [17, 16]);
      const restored = await queue.due('401', undefined, new Set(['-40']), new Set(['-40']));
      assert.equal(restored.length, 15);
      for (const item of [...visible, ...restored]) await queue.settle('401', item, true);
    });
    await t.test('recovery stages exhausted replies once and preserves active timers, identities and edits', async () => {
      const retry = { ...command, revision: report.sources[0].revision, action: 'retry' };
      await pool.query(`INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason)
        SELECT 101,-123,n,8,NULL,'unknown' FROM generate_series(10,34) n;
        INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason)
        VALUES (101,-123,35,3,now()+interval '1 hour','unknown'),(102,-123,10,8,NULL,'unknown'),(101,-124,10,8,NULL,'unknown')`);
      const before = await pool.query('SELECT * FROM telegram_deferred_replies WHERE message_id=35 OR telegram_user_id=102 OR chat_id=-124 ORDER BY revision');
      await Promise.all([monitoring.control(retry), monitoring.control(retry)]);
      const [row] = (await monitoring.list('Source', 0)).sources;
      assert.equal(row.recovering, 25);
      assert.equal(row.dueReplies, 12);
      assert.equal(row.pending, 26);
      assert.equal(row.exhausted, 0);
      assert.deepEqual(row.replyReasons, { unknown: 26 });
      assert.ok(Date.parse(row.nextReplyAt) > Date.now());
      assert.deepEqual((await pool.query('SELECT * FROM telegram_deferred_replies WHERE message_id=35 OR telegram_user_id=102 OR chat_id=-124 ORDER BY revision')).rows, before.rows);
      const batch = await history.deferred.due('101');
      assert.equal(batch.length, 12);
      await history.deferred.settle('101', batch[0], 'missing');
      await history.deferred.settle('101', batch[1], 'transient');
      await history.deferred.enqueue('101', { ...batch[2], edited: true, editPts: 99 });
      await history.deferred.settle('101', batch[2], true);
      await monitoring.control(retry);
      const [after] = (await monitoring.list('Source', 0)).sources;
      assert.equal(after.exhausted, 1);
      assert.equal(after.recovering, 23);
      assert.deepEqual(after.replyReasons, { missing: 1, transient: 1, queued: 1, unknown: 23 });
      const fresh = await history.deferred.due('101');
      assert.ok(fresh.some(row => row.editPts === 99));
      await pool.query('DELETE FROM telegram_deferred_replies WHERE chat_id IN (-123,-124)');
    });
    await t.test('manual retries take up to four early places and leave room for the oldest due items', async () => {
      for (const chatId of ['-1001', '-1002']) {
        for (let messageId = 1; messageId <= 12; messageId++) {
          await history.deferred.enqueue('102', { chatId, messageId });
        }
      }
      const due = await history.deferred.due('102', new Set(['-1002']));
      assert.equal(due.length, 12);
      assert.deepEqual(due.slice(0, 4).map(item => item.chatId), Array(4).fill('-1002'));
      assert.deepEqual(due.slice(4).map(item => item.chatId), Array(8).fill('-1001'));
      assert.equal(new Set(due.map(item => item.revision)).size, 12);
      for (const item of due) await history.deferred.settle('102', item, true);
      const remaining = await history.deferred.due('102', new Set(['-1001']));
      assert.equal(new Set(remaining.map(item => item.revision)).size, 12);
      for (const item of remaining) await history.deferred.settle('102', item, true);
    });
    await pool.query(`INSERT INTO telegram_memberships(account,chat_id,title,username,kind)
      SELECT 'reader', -n, 'Page ' || n, '', 'channel' FROM generate_series(301,351) n`);
    const lastPage = await monitoring.list('Page ', 50);
    assert.equal(lastPage.total, 51);
    assert.equal(lastPage.delayed, 51);
    assert.equal(lastPage.sources.length, 1);
    assert.equal(lastPage.sources[0].title, 'Page 301');
    await pool.query("DELETE FROM telegram_memberships WHERE account='reader' AND chat_id BETWEEN -351 AND -301");
    const initial = await history.snapshot('reader', '101', 1000);
    assert.equal(initial.lastDiscussionId, null);
    const firstSeen = initial.starts.get('-123');
    assert.ok(firstSeen > 1000);
    assert.equal(initial.starts.get('-1001234567890'), initial.visitors[0].since);
    await pool.query("UPDATE telegram_memberships SET title='Source renamed' WHERE account='reader' AND chat_id=-123");
    assert.equal((await history.snapshot('reader', '101', 2000)).starts.get('-123'), firstSeen);
    await history.saveDiscussionPosition('101', '-1001234567890');
    assert.equal((await history.snapshot('reader-b', '102', 2000)).lastDiscussionId, null);
    assert.equal(initial.visitors.length, 1);
    const target = initial.visitors[0];
    assert.equal(await history.eligible('reader', '101', target), true);
    assert.equal(await history.eligible('reader', '102', target), false);
    await history.advance('101', target.chatId, 0, 45);
    await history.advance('101', target.chatId, 0, 15);
    await history.advance('101', target.chatId, 1, 12);
    const resumed = await history.snapshot('reader', '101', 2000);
    assert.equal(resumed.startedAt, 1000);
    assert.equal(resumed.lastDiscussionId, '-1001234567890');
    assert.deepEqual(resumed.cursors, new Map([['-1001234567890:0', 45], ['-1001234567890:1', 12]]));
    assert.equal((await history.snapshot('reader-b', '102', 2000)).cursors.size, 0);
    await history.advance('101', '-123', 0, 42);
    await history.advance('101', '-123', 1, 90);
    assert.equal((await monitoring.list('Source', 0)).sources[0].historyCursor, '42');
    const joined = await pool.query(`
      UPDATE telegram_join_targets SET account = 'reader', chat_id = -1001234567890, status = 'joined'
      WHERE target_kind = 'username'
      RETURNING account, chat_id, status
    `);
    assert.deepEqual(joined.rows, [{ account: 'reader', chat_id: '-1001234567890', status: 'joined' }]);
    assert.equal(await history.eligible('reader', '101', target), false);
    await assert.rejects(pool.query(`
      INSERT INTO telegram_join_targets (account, target_kind, target_value, status)
      VALUES ('reader-b', 'username', 'public_group', 'assigned')
    `), { code: '23505' });
    await assert.rejects(pool.query(`
      UPDATE telegram_join_targets SET chat_id = -1001234567890
      WHERE target_kind = 'invite_hash'
    `), { code: '23505' });

    const cleanup = await pool.query(`
      INSERT INTO telegram_cleanup_runs (account) VALUES ('reader'), ('reader-b')
      RETURNING id, account, status
    `);
    const { id: cleanupId, ...firstRun } = cleanup.rows[0];
    assert.deepEqual(firstRun, { account: 'reader', status: 'queued' });
    await assert.rejects(pool.query("INSERT INTO telegram_cleanup_runs (account) VALUES ('reader')"), { code: '23505' });

    const dialogs = await pool.query(`
      INSERT INTO telegram_cleanup_dialogs (cleanup_id, peer_id, kind, status)
      VALUES ($1, 9007199254740993, 'private', 'removed'), ($1, -1001234567890, 'channel', 'blocked')
      RETURNING peer_id, kind, status
    `, [cleanupId]);
    assert.deepEqual(dialogs.rows, [
      { peer_id: '9007199254740993', kind: 'private', status: 'removed' },
      { peer_id: '-1001234567890', kind: 'channel', status: 'blocked' },
    ]);
    await pool.query("UPDATE telegram_cleanup_runs SET status = 'partial', finished_at = now() WHERE id = $1", [cleanupId]);
    await pool.query("INSERT INTO telegram_cleanup_runs (account) VALUES ('reader')");

    const phrases = await pool.query(`
      INSERT INTO monitored_phrases (phrase, phrase_key, priority)
      VALUES ('Перекрыто движение', 'перекрыто движение', 20)
      RETURNING id, priority, enabled
    `);
    const [{ id: firstPhraseId }] = phrases.rows;
    assert.deepEqual(phrases.rows, [{ id: firstPhraseId, priority: 20, enabled: true }]);
    await assert.rejects(pool.query(`
      INSERT INTO monitored_phrases (phrase, phrase_key)
      VALUES ('перекрыто движение', 'перекрыто движение')
    `), { code: '23505' });
    await assert.rejects(pool.query(`
      INSERT INTO monitored_phrases (phrase, phrase_key, priority) VALUES ('новости', 'новости', -1)
    `), { code: '23514' });
    await assert.rejects(pool.query(`
      INSERT INTO monitored_phrases (phrase, phrase_key) VALUES ('   ', '')
    `), { code: '23514' });

    const users = await pool.query(`
      INSERT INTO monitored_telegram_users (user_id) VALUES (9007199254740993)
      RETURNING user_id, priority, enabled
    `);
    assert.deepEqual(users.rows, [{ user_id: '9007199254740993', priority: 0, enabled: true }]);
    await assert.rejects(pool.query('INSERT INTO monitored_telegram_users (user_id) VALUES (0)'), { code: '23514' });

    await t.test('loads enabled rules for exact sender and Unicode matching', async () => {
      const { rows: [cafe] } = await pool.query(`
        INSERT INTO monitored_phrases (phrase, phrase_key, priority, enabled)
        VALUES ('Café', 'café', 11, true), ('закрыто', 'закрыто', 30, false)
        RETURNING id
      `);
      await pool.query(`
        INSERT INTO monitored_telegram_users (user_id, priority, enabled)
        VALUES (99, 30, false), (100, 21, true)
      `);
      const rules = await loadStoredRules(pool);
      const metadata = { comment: '', collectionId: null, collectionName: null };
      assert.deepEqual(rules, [
        { ...metadata, ruleId: firstPhraseId, kind: 'phrase', value: 'Перекрыто движение', priority: 20 },
        { ...metadata, ruleId: cafe.id, kind: 'phrase', value: 'Café', priority: 11 },
        { ...metadata, ruleId: '100', kind: 'sender', value: '100', priority: 21 },
        { ...metadata, ruleId: '9007199254740993', kind: 'sender', value: '9007199254740993', priority: 0 },
      ]);
      const match = compileRules(rules, { combineDuplicates: true });
      assert.deepEqual(match({ text: 'ПЕРЕКРЫТО ДВИЖЕНИЕ у CAFE\u0301', senderId: '9007199254740993' }), [
        { ...rules[0], matchedText: 'ПЕРЕКРЫТО ДВИЖЕНИЕ' },
        { ...rules[1], matchedText: 'CAFE\u0301' },
        { ...rules[3], matchedText: '9007199254740993' },
      ]);
      assert.deepEqual(match({ text: 'закрыто', senderId: '99' }), []);
      assert.deepEqual(match({ senderId: '9007199254740992' }), []);
    });

    await t.test('disabled database rules suppress the file fallback', async () => {
      const before = await readRuleRevision(pool);
      const fallback = [{ kind: 'phrase', value: 'Перекрыто движение', priority: 20 }];
      await pool.query('UPDATE monitored_phrases SET enabled = false');
      const disabled = await readRuleRevision(pool);
      assert.notEqual(disabled, before);
      await pool.query('DELETE FROM monitored_telegram_users');
      const deleted = await readRuleRevision(pool);
      assert.notEqual(deleted, disabled);
      await pool.query("INSERT INTO rule_collections (name, name_key) VALUES ('Sample', 'sample')");
      assert.notEqual(await readRuleRevision(pool), deleted);
      assert.deepEqual(await loadStoredRules(pool), []);

      await pool.query('DELETE FROM monitored_phrases');
      await pool.query('INSERT INTO monitored_telegram_users (user_id, enabled) VALUES (99, false)');
      const rules = await loadStoredRules(pool);
      assert.deepEqual(rules, []);
      assert.deepEqual(compileRules(rules ?? fallback)({ text: 'Перекрыто движение' }), []);
    });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
