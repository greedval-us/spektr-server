import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { coverTarget, reconcileReadyReimports, releaseDepartedAlias, reopenDepartedTarget } from '../src/modules/targets/infrastructure/postgres/target-coverage.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('target coverage records the verified owner across aliases and respects identity, newer snapshots and competing updates', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the target coverage test',
}, async () => {
  const schema = 'spektr_coverage_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = createPool(url.toString());
  const store = createMembershipStore(db);
  async function add(name, kind = 'username') {
    const result = await db.query('INSERT INTO telegram_join_targets (target_kind, target_value) VALUES ($1, $2) RETURNING *', [kind, name]);
    return result.rows[0];
  }
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(db);
    const chat = { chatId: '-1009007199254740', title: 'News', username: 'MyNews', kind: 'channel' };
    await db.query("INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ('alpha', 17, false)");
    await store.replace('alpha', '17', [chat]);
    const publicRef = await add('mynews');
    const covered = await coverTarget(db, publicRef);
    assert.deepEqual([covered.status, covered.account, covered.chat_id], ['already_member', 'alpha', chat.chatId]);
    assert.equal((await db.query("SELECT accepts_joins FROM telegram_accounts WHERE account = 'alpha'")).rows[0].accepts_joins, false);
    assert.equal(await coverTarget(db, publicRef), null);
    const privateRef = await add('UnknownAlias', 'invite_hash');
    assert.equal(await coverTarget(db, privateRef), null);
    const alias = await coverTarget(db, privateRef, { chatId: chat.chatId });
    assert.equal(alias.account, 'alpha');
    assert.equal(alias.chat_id, covered.chat_id);
    assert.equal(await coverTarget(db, await add('other'), { chatId: '-200' }), null);

    const owner = { accountName: 'member', userId: '18' };
    const first = await add('A', 'invite_hash');
    const second = await add('B', 'invite_hash');
    const liveResults = await Promise.all([first, second].map(row => coverTarget(db, row, { chatId: '-55', owner })));
    assert.ok(liveResults.every(row => row.status === 'already_member' && row.account === 'member'));
    assert.equal((await db.query("SELECT accepts_joins FROM telegram_accounts WHERE account = 'member'")).rows[0].accepts_joins, true);

    const historical = await add('C', 'invite_hash');
    assert.equal((await coverTarget(db, historical, { chatId: '-55' })).account, 'member');
    await store.replace('member', '18', []);
    assert.equal(await coverTarget(db, await add('D', 'invite_hash'), { chatId: '-55' }), null);
    await db.query("INSERT INTO telegram_join_targets (target_kind,target_value,status,account,chat_id,membership_observed_at) VALUES ('username','after_scan','joined','member',-55,clock_timestamp())");
    assert.equal((await coverTarget(db, await add('E', 'invite_hash'), { chatId: '-55' })).account, 'member');
    await assert.rejects(db.query("INSERT INTO telegram_join_targets (target_kind,target_value,status,account,chat_id) VALUES ('username','again','joining','member',-55)"), { code: '23505' });

    await store.replace('member', '999', [{ ...chat, username: 'wrong_owner', chatId: '-71' }]);
    assert.equal(await coverTarget(db, await add('wrong_owner')), null);
    const joined = (await db.query("SELECT * FROM telegram_join_targets WHERE target_value = 'after_scan'")).rows[0];
    assert.equal((await reopenDepartedTarget(db, joined)).status, 'pending');
    await store.replace('beta', '19', [{ ...chat, chatId: '-72' }]);
    const stale = await add('before_assignment');
    await db.query("UPDATE telegram_join_targets SET status = 'assigned', account = 'alpha' WHERE id = $1", [stale.id]);
    assert.equal(await coverTarget(db, stale, { chatId: chat.chatId }), null);
    const moved = await add('before_resolution');
    await db.query('UPDATE telegram_join_targets SET chat_id = -73 WHERE id = $1', [moved.id]);
    assert.equal(await coverTarget(db, moved, { chatId: chat.chatId }), null);
    assert.equal((await db.query('SELECT chat_id FROM telegram_join_targets WHERE id = $1', [moved.id])).rows[0].chat_id, '-73');
    const conflict = await add('temporary');
    // A reassigned public name is ambiguous until a read-only check supplies the peer ID.
    await store.replace('alpha', '17', [{ ...chat, username: 'temporary' }]);
    await store.replace('beta', '19', [{ ...chat, username: 'temporary', chatId: '-72' }]);
    assert.equal(await coverTarget(db, conflict), null);
    assert.equal((await coverTarget(db, conflict, { chatId: '-72' })).account, 'beta');

    // Different accounts can verify the same chat without making its name ambiguous.
    const shared = { ...chat, username: 'shared_chat', chatId: '-74' };
    await store.replace('alpha', '17', [shared]);
    await store.replace('beta', '19', [shared]);
    const match = await coverTarget(db, await add('shared_chat'));
    assert.deepEqual([match.account, match.chat_id], ['alpha', '-74']);

    // A scan starting before a join can legitimately omit it even when that scan finishes later.
    const verified = { accountName: 'rescan', userId: '21' };
    const scanStart = await store.identify('rescan', '21');
    const exact = await coverTarget(db, await add('exact_ref'), { chatId: '-80', owner: verified });
    const deferred = await coverTarget(db, await add('deferred_ref'), { chatId: '-81', owner: verified });
    const retained = await coverTarget(db, await add('retained_ref'), { chatId: '-82', owner: verified });
    await db.query('UPDATE telegram_join_targets SET recheck_membership = true WHERE id IN ($1, $2)', [deferred.id, retained.id]);
    await store.replace('rescan', '21', [], scanStart);
    assert.equal((await reopenDepartedTarget(db, exact)).status, 'already_member');
    assert.equal((await db.query('SELECT recheck_membership FROM telegram_join_targets WHERE id = $1', [deferred.id])).rows[0].recheck_membership, true);
    assert.equal((await coverTarget(db, await add('late_alias'), { chatId: '-80' })).account, 'rescan');

    await store.replace('rescan', '21', [{ ...chat, chatId: '-82' }], await store.identify('rescan', '21'));
    const state = await db.query(`SELECT id,status,account,chat_id,recheck_membership FROM telegram_join_targets
      WHERE id IN ($1,$2,$3) ORDER BY id`, [exact.id, deferred.id, retained.id]);
    assert.deepEqual(state.rows.map(t => [t.status, t.account, t.chat_id, t.recheck_membership]), [
      ['already_member', 'rescan', '-80', false], ['pending', null, null, false], ['already_member', 'rescan', '-82', false],
    ]);
    const reopened = await reopenDepartedTarget(db, exact);
    assert.deepEqual([reopened.status, reopened.account, reopened.chat_id, reopened.membership_observed_at, reopened.join_failures],
      ['pending', null, null, null, 0]);
    assert.equal((await reopenDepartedTarget(db, retained)).status, 'already_member');
    await store.replace('rescan', '22', [{ ...chat, chatId: '-82' }]);
    assert.equal((await reopenDepartedTarget(db, retained)).status, 'pending');

    const canonical = (await db.query(`INSERT INTO telegram_join_targets
      (target_kind, target_value, status, account, chat_id, membership_observed_at)
      VALUES ('username', 'former_canonical', 'joined', 'alpha', -911, clock_timestamp()) RETURNING *`)).rows[0];
    const newLink = await add('NewLink', 'invite_hash');
    await store.replace('alpha', '17', [{ ...chat, chatId: '-911' }]);
    assert.equal(await releaseDepartedAlias(db, '-911', newLink.id), false);
    await store.replace('alpha', '17', []);
    assert.equal(await releaseDepartedAlias(db, '-911', canonical.id), false);
    assert.equal(await releaseDepartedAlias(db, '-911', newLink.id), true);
    const archived = (await db.query('SELECT * FROM telegram_join_targets WHERE id = $1', [canonical.id])).rows[0];
    assert.deepEqual([archived.status, archived.account, archived.chat_id], ['left', 'alpha', '-911']);
    await db.query("UPDATE telegram_join_targets SET status = 'joining', account = 'alpha', chat_id = -911 WHERE id = $1", [newLink.id]);
    assert.equal((await reopenDepartedTarget(db, archived)).status, 'pending');

    // A flag committed after snapshot publication is picked up by the next queue drain.
    const lateOwner = { accountName: 'alpha', userId: '17' };
    const missing = await coverTarget(db, await add('late_missing'), { chatId: '-921', owner: lateOwner });
    const present = await coverTarget(db, await add('late_present'), { chatId: '-922', owner: lateOwner });
    await store.replace('alpha', '17', [{ ...chat, chatId: '-922' }]);
    await db.query('UPDATE telegram_join_targets SET recheck_membership = true WHERE id IN ($1,$2)', [missing.id, present.id]);
    assert.equal(await reconcileReadyReimports(db, []), 0);
    assert.equal(await reconcileReadyReimports(db, ['beta']), 0);
    assert.equal(await reconcileReadyReimports(db, ['alpha']), 1);
    const reconciled = await db.query('SELECT status, recheck_membership FROM telegram_join_targets WHERE id IN ($1,$2) ORDER BY id',
      [missing.id, present.id]);
    assert.deepEqual(reconciled.rows, [
      { status: 'pending', recheck_membership: false }, { status: 'already_member', recheck_membership: false },
    ]);
    assert.equal(await reconcileReadyReimports(db, ['alpha']), 0);
  } finally {
    await db.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});
