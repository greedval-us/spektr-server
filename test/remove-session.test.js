import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { removeSessionData } from '../src/modules/sessions/infrastructure/postgres/remove-session.js';
import { createTargetService } from '../src/db/targets.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('shared transfers select saved owners in bulk, preserving identities and active reservations', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the shared transfer test',
}, async t => {
  const schema = 'spektr_shared_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const chats = Array.from({ length: 102 }, (_, i) => ({
    chatId: String(-1 - i), title: 'Common ' + i, username: i % 2 ? '' : 'public' + i, kind: 'group',
  }));
  await pool.query(`INSERT INTO telegram_accounts(account, telegram_user_id, accepts_joins)
    VALUES ('gone', 1, true), ('paused', 2, false), ('changed', 3, true), ('other', 4, true)`);
  const store = createMembershipStore(pool);
  await store.replace('gone', '1', chats);
  await store.replace('paused', '2', chats.slice(0, 50));
  await store.replace('reader', '5', chats.slice(0, 100));
  await store.replace('absent', '6', chats);
  await store.replace('changed', '7', chats);
  await store.replace('alias', '4', chats);
  await pool.query(`INSERT INTO telegram_join_targets(account, target_kind, target_value, chat_id, status)
    SELECT 'gone', 'username', username, chat_id, 'joined'
    FROM telegram_memberships WHERE account = 'gone' AND username <> ''`);
  const client = await pool.connect();
  const queries = t.mock.method(client, 'query');
  try {
    const result = await removeSessionData({ connect: async () => client }, 'gone', ['paused', 'reader', 'changed', 'alias']);
    assert.deepEqual(result, { queuedCount: 1, coveredCount: 100, needsInviteCount: 1 });
    assert.ok(queries.mock.callCount() < 30, 'common chats must not require per-chat queries');
  } finally {
    queries.mock.restore();
  }
  const { rows } = await pool.query(`SELECT t.chat_id, t.account, t.status, a.accepts_joins,
      t.membership_observed_at = s.synced_at AS exact_time
    FROM telegram_join_targets t
    LEFT JOIN telegram_accounts a ON a.account=t.account
    LEFT JOIN telegram_membership_snapshots s ON s.account=t.account
    ORDER BY t.chat_id DESC`);
  assert.deepEqual(rows, chats.map(({ chatId }, i) => ({
    chat_id: chatId, account: i < 50 ? 'paused' : i < 100 ? 'reader' : null,
    status: i < 100 ? 'already_member' : i === 100 ? 'pending' : 'needs_invite',
    accepts_joins: i < 100 ? i >= 50 : null, exact_time: i < 100 ? true : null,
  })));
});

test('large independent transfers use a bounded query count while respecting active workers', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the batched session transfer test',
}, async t => {
  const schema = 'spektr_batch_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  t.after(() => admin.end());
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  try {
    await migrate(pool);
    const chats = Array.from({ length: 500 }, (_, i) => ({
      chatId: String(-1 - i), title: 'Group ' + i, username: i % 2 ? '' : 'public' + i, kind: 'group',
    }));
    await pool.query("INSERT INTO telegram_accounts(account, telegram_user_id) VALUES ('retired', 1)");
    await createMembershipStore(pool).replace('retired', '1', chats);
    const { rows: [first] } = await pool.query(`
      INSERT INTO telegram_join_targets(account, target_kind, target_value, chat_id, status)
      SELECT 'retired', 'username', username, chat_id, 'joined'
      FROM telegram_memberships WHERE username <> '' RETURNING id`);
    const worker = await pool.connect();
    try {
      await worker.query("SELECT pg_advisory_lock(hashtextextended(current_schema() || ':spektr-target:' || $1, 0))", [first.id]);
      await assert.rejects(removeSessionData(pool, 'retired', []), { code: 'ABORTED' });
      assert.equal((await pool.query("SELECT 1 FROM telegram_memberships WHERE account='retired'")).rowCount, 500);
    } finally {
      await worker.query('SELECT pg_advisory_unlock_all()');
      worker.release();
    }
    const client = await pool.connect();
    const queries = t.mock.method(client, 'query');
    try {
      const result = await removeSessionData({ connect: async () => client }, 'retired', []);
      assert.deepEqual(result, { queuedCount: 250, coveredCount: 0, needsInviteCount: 250 });
      assert.ok(queries.mock.callCount() < 30, 'the number of queries must not grow per transferred chat');
    } finally {
      queries.mock.restore();
    }
    const transferred = await pool.query(`
      SELECT chat_id, title, status, target_value FROM telegram_join_targets WHERE account IS NULL ORDER BY chat_id DESC`);
    assert.deepEqual(transferred.rows, chats.map(chat => ({
      chat_id: chat.chatId, title: chat.title, status: chat.username ? 'pending' : 'needs_invite',
      target_value: chat.username || chat.chatId,
    })));
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  }
});

test('deleting a session transfers each outstanding chat or reference exactly once', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the session removal test',
}, async () => {
  const schema = 'spektr_remove_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  const store = createMembershipStore(pool);
  const chat = (chatId, username = '') => ({ chatId, username, title: 'Chat ' + chatId, kind: 'group' });
  const remaining = ['online', 'paused'];
  const noWork = { queuedCount: 0, coveredCount: 0, needsInviteCount: 0 };
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(pool);
    await pool.query(`INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
      VALUES ('gone', 1, true), ('online', 2, true), ('paused', 3, false)`);
    await pool.query(`INSERT INTO telegram_join_targets (account, target_kind, target_value, status, chat_id) VALUES
      ('gone','invite_hash','OldPrivate','joined',-30), ('gone','invite_hash','Alias','already_member',-30),
      ('gone','username','alreadygone','joined',-60), ('gone','invite_hash','Approval','awaiting_approval',NULL),
      ('gone','username','publicchat','assigned',NULL), ('gone','username','failed','failed',NULL),
      ('paused','invite_hash','OtherOwner','joined',-50), ('gone','invite_hash','Aliases','already_member',-50)`);
    await store.replace('gone', '1', [chat('-10', 'PublicChat'), chat('-20'), chat('-30'), chat('-40'), chat('-50')]);
    await store.replace('paused', '3', [chat('-40'), chat('-50')]);
    await pool.query("INSERT INTO server_logs (level,event,message,account) VALUES ('info','test','test','gone')");
    await pool.query("INSERT INTO telegram_cleanup_runs (account) VALUES ('gone')");
    await assert.rejects(removeSessionData(pool, 'gone', remaining), { code: 'FAILED_PRECONDITION' });
    assert.equal((await store.list({ accountName: 'gone' })).memberships.length, 5);
    await pool.query("UPDATE telegram_cleanup_runs SET status = 'succeeded', finished_at = now() WHERE account = 'gone'");
    const worker = await pool.connect();
    try {
      await worker.query("SELECT pg_advisory_lock(hashtextextended(current_schema() || ':spektr-account:gone', 0))");
      await assert.rejects(removeSessionData(pool, 'gone', remaining), { code: 'ABORTED' });
    } finally {
      await worker.query('SELECT pg_advisory_unlock_all()');
      worker.release();
    }
    assert.deepEqual(await removeSessionData(pool, 'gone', remaining), { queuedCount: 3, coveredCount: 2, needsInviteCount: 1 });
    assert.deepEqual(await removeSessionData(pool, 'gone', remaining), noWork);
    for (const table of ['telegram_accounts', 'telegram_cleanup_runs', 'telegram_membership_snapshots', 'telegram_join_targets']) {
      assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE account = 'gone'`)).rowCount, 0);
    }
    assert.equal((await pool.query("SELECT 1 FROM server_logs WHERE account = 'gone'")).rowCount, 1);
    const targets = (await pool.query(`SELECT target_kind,target_value,chat_id,status,account FROM telegram_join_targets
      WHERE status NOT IN ('left','failed') ORDER BY chat_id DESC NULLS LAST`)).rows;
    assert.deepEqual(targets.map(row => [row.chat_id, row.status, row.account]), [
      ['-10', 'pending', null], ['-20', 'needs_invite', null], ['-30', 'pending', null],
      ['-40', 'already_member', 'paused'], ['-50', 'joined', 'paused'], [null, 'pending', null],
    ]);
    assert.equal(targets[0].target_value, 'publicchat');
    assert.equal(targets.at(-1).target_value, 'Approval');

    const reader = { accountName: 'online', userId: '2' };
    const joined = [];
    const monitor = {
      connectedSessions: () => [reader],
      targetAccount: () => ({ ...reader, inspect: async () => ({ status: 'not_joined', chatId: '' }),
        join: async ref => { joined.push(ref.value); return { status: 'joined', chatId: ref.chatId || '-20' }; } }),
    };
    const service = createTargetService({ pool, monitor });
    const placeholder = (await service.list({})).targets.find(target => target.status === 'needs_invite');
    assert.equal(placeholder.reference, 'Chat -20');
    assert.equal((await service.join({ accountName: 'online', id: placeholder.id })).status, 'needs_invite');
    assert.deepEqual(joined, []);
    const invite = await service.add({ reference: 'https://t.me/+NewPrivate' });
    assert.equal((await service.join({ accountName: 'online', id: invite.id })).status, 'joined');
    assert.deepEqual(joined, ['NewPrivate']);
    assert.deepEqual((await pool.query('SELECT target_value FROM telegram_join_targets WHERE chat_id = -20')).rows,
      [{ target_value: 'NewPrivate' }]);
    assert.equal((await service.add({ reference: 'https://t.me/+Alias' })).reference, 'https://t.me/+OldPrivate');
    const oldTarget = (await service.list({})).targets.find(target => target.chatId === '-30');
    await pool.query("UPDATE telegram_join_targets SET next_join_at = now() + interval '1 hour' WHERE id <> $1", [oldTarget.id]);
    assert.equal(await service.processNext(), true);
    assert.deepEqual(joined, ['NewPrivate', 'OldPrivate']);
    assert.deepEqual((await pool.query('SELECT account,status FROM telegram_join_targets WHERE id = $1', [oldTarget.id])).rows,
      [{ account: 'online', status: 'joined' }]);

    await store.replace('unregistered', '4', [chat('-70')]);
    assert.deepEqual(await removeSessionData(pool, 'unregistered', []), { ...noWork, needsInviteCount: 1 });
    await store.replace('late', '5', [chat('-70', 'PublicNow')]);
    assert.deepEqual((await pool.query('SELECT account,status FROM telegram_join_targets WHERE chat_id = -70')).rows,
      [{ account: 'late', status: 'already_member' }]);
    assert.equal((await service.add({ reference: '@PublicNow' })).status, 'already_member');
    assert.deepEqual((await pool.query('SELECT target_value FROM telegram_join_targets WHERE chat_id = -70')).rows,
      [{ target_value: 'publicnow' }]);
    await pool.query("INSERT INTO telegram_accounts (account, telegram_user_id) VALUES ('replacement', 1)");
  } finally {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});
