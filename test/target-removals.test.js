import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Api } from 'teleproto';
import { createCaptureService } from '../src/modules/capture/index.ts';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { isCovered, isScheduled, isRemovalResult, targetStatus } from '../src/contracts/targets.js';
import { lockSql } from '../src/db/lock-keys.js';
import { processTargetRemoval } from '../src/modules/targets/infrastructure/queue-maintenance.ts';
import { planDeparture } from '../src/modules/targets/domain/removal-policy.ts';
import { removeSessionData } from '../src/modules/sessions/infrastructure/postgres/remove-session.js';
import { createTargetService } from '../src/db/targets.js';
import { leaveGroup } from '../src/modules/targets/infrastructure/telegram/leave-group.js';

test('a single departure only leaves the matching group, including archived channels, protecting owners and private dialogs', async () => {
  const client = { async *iterDialogs(options) {
    assert.deepEqual(options, { includeCommunities: true });
    yield { id: '7', entity: new Api.User({ id: 7n }) };
    yield { id: '-7', entity: new Api.Chat({ id: 7n }) };
    yield { id: '-8', entity: new Api.Chat({ id: 8n, creator: true }) };
    yield { id: '-1007', entity: new Api.Channel({ id: 7n }),
      inputEntity: new Api.InputPeerChannel({ channelId: 7n, accessHash: 9n }) };
  } };
  const requests = [];
  const leave = id => leaveGroup(client, () => {}, async req => requests.push(req), id);
  assert.equal(await leaveGroup(client, () => {}, async req => requests.push(req), '-7', async () => false), 'retained');
  assert.equal(await leave('-7'), 'left');
  assert.equal(await leave('-1007'), 'left');
  assert.equal(await leave('-8'), 'owner');
  assert.equal(await leave('-83'), 'absent');
  await assert.rejects(leave('7'), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(requests.map(req => req.className), ['messages.DeleteChatUser', 'channels.LeaveChannel']);
  assert.equal(requests[0].revokeHistory, false);
  assert(requests[0].userId instanceof Api.InputUserSelf);
});

const database = {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the PostgreSQL target removal tests',
};

test('a departure is planned only for owned targets with evidence or an unresolved join', () => {
  const row = { account: 'reader', status: 'assigned', chat_id: null };
  const waiting = { status: 'awaiting_approval', approval_check_failed: false };
  const failed = { status: 'failed', approval_check_failed: true };
  const confirmed = { status: 'already_member', approval_check_failed: false };
  const check = { account: 'reader', checkApproval: true };
  const leave = { account: 'reader', checkApproval: false };
  assert.equal(planDeparture(row, [], false), null);
  assert.equal(planDeparture({ ...row, account: null }, [confirmed], true), null);
  assert.equal(planDeparture({ ...row, status: 'failed' }, [], false), null);
  assert.deepEqual(planDeparture({ ...row, status: 'failed', chat_id: '-7' }, [], false), leave);
  assert.deepEqual(planDeparture(row, [waiting], false), check);
  assert.deepEqual(planDeparture(row, [failed], false), check);
  assert.deepEqual(planDeparture(row, [waiting, confirmed], false), leave);
  assert.deepEqual(planDeparture(row, [waiting], true), leave);
});

async function databaseFor(t) {
  const schema = 'test_remove_target_' + randomUUID().replaceAll('-', '');
  const admin = createPool(process.env.TEST_DATABASE_URL);
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  await migrate(pool);
  return pool;
}

test('session page SQL agrees with the public waiting and joined status predicates', database, async t => {
  const pool = await databaseFor(t);
  const accountName = 'reader';
  const targets = createTargetService({ pool });
  await pool.query('INSERT INTO telegram_accounts (account, telegram_user_id) VALUES ($1, 11)', [accountName]);
  const assigned = [];
  for (const [index, status] of Object.values(targetStatus).entries()) {
    if (isRemovalResult(status)) continue;
    // Pending and linkless targets cannot have an owner until assigned.
    const owner = [targetStatus.pending, targetStatus.needsInvite].includes(status) ? null : accountName;
    const chat = String(-100 - index);
    const linkless = status === targetStatus.needsInvite;
    await pool.query(`INSERT INTO telegram_join_targets (account, status, chat_id, target_kind, target_value)
      VALUES ($1, $2, $3, $4, $5)`, [owner, status, chat, linkless ? 'chat_id' : 'username', linkless ? chat : status]);
    if (owner) assigned.push(status);
  }
  for (const [category, predicate] of [['waiting', isScheduled], ['joined', isCovered]]) {
    const page = await targets.listSession({ accountName, category });
    assert.deepEqual(page.targets.map(item => item.status).sort(), assigned.filter(predicate).sort());
  }
});

test('a busy account cannot stall departures for another account', database, async t => {
  const pool = await databaseFor(t);
  const sessions = [{ accountName: 'first', userId: '11' }, { accountName: 'second', userId: '12' }];
  const left = [];
  const monitor = {
    connectedSessions: () => sessions,
    targetAccount(name) {
      const session = sessions.find(s => s.accountName === name);
      return { userId: session.userId, async leaveGroup(chatId) { left.push([name, chatId]); return 'left'; } };
    },
  };
  await pool.query(`INSERT INTO telegram_target_removals
    (account, telegram_user_id, chat_id, target_kind, target_value, check_approval, next_attempt_at)
    VALUES ('first',11,-1,'chat_id','-1',false,now()-interval '2 minutes'),
           ('first',11,-2,'chat_id','-2',false,now()-interval '1 minute'),
           ('second',12,-3,'chat_id','-3',false,now())`);
  const busy = await pool.connect();
  try {
    await busy.query(`SELECT pg_advisory_lock(${lockSql.account})`, ['first']);
    assert.equal(await processTargetRemoval(pool, monitor), true);
    assert.equal(await processTargetRemoval(pool, monitor), false);
    assert.deepEqual(left, [['second', '-3']]);
  } finally {
    try { await busy.query(`SELECT pg_advisory_unlock(${lockSql.account})`, ['first']); }
    finally { busy.release(true); }
  }
  assert.equal(await processTargetRemoval(pool, monitor), true);
  assert.equal(await processTargetRemoval(pool, monitor), true);
  assert.equal(await processTargetRemoval(pool, monitor), false);
  assert.deepEqual(left, [['second', '-3'], ['first', '-1'], ['first', '-2']]);
});

test('removing a target cancels only its aliases, waits for Telegram and invalidates stale membership scans', database, async t => {
  const pool = await databaseFor(t);
  const memberships = createMembershipStore(pool);
  const reader = { accountName: 'reader', userId: '11' };
  const other = { accountName: 'other', userId: '12' };
  const peer = { chatId: '-707', kind: 'group', title: 'Club', username: 'club' };
  const owned = { chatId: '-808', kind: 'channel', title: 'Mine', username: '' };
  for (const user of [reader,other]) await memberships.replace(user.accountName, user.userId, [peer,owned]);
  const oldScan = await memberships.identify(reader.accountName, reader.userId);
  let online = [];
  let approved = false;
  const attempts = [];
  const capture = createCaptureService(pool);
  await capture.assign({ ...reader, chatIds: [peer.chatId], paused: true });
  const targets = createTargetService({ pool, onMembershipsChanged: capture.refresh, monitor: {
    connectedSessions: () => online,
    targetAccount(name) {
      assert.equal(name, reader.accountName);
      return {
        userId: reader.userId,
        inspect: async () => ({ status: approved ? 'joined' : 'not_joined', chatId: approved ? '-909' : '' }),
        leaveGroup: async chatId => {
          attempts.push(chatId);
          return chatId === owned.chatId ? 'owner' : 'left';
        },
      };
    },
  } });
  await pool.query(`INSERT INTO telegram_accounts (account,telegram_user_id) VALUES ('reader',11),('other',12)`);
  const { rows } = await pool.query(`INSERT INTO telegram_join_targets (account, target_kind, target_value, chat_id, status)
    VALUES ('reader','username','club',-707,'left'),('reader','invite_hash','Alias',-707,'already_member'),
           ('other','invite_hash','Elsewhere',-707,'already_member') RETURNING id`);
  const id = rows[0].id;
  const beforeRemoval = (await targets.list()).targets;
  await assert.rejects(targets.remove({ id, expectedAccountName: '' }), { code: 'ABORTED' });
  await assert.rejects(targets.remove({ id, expectedAccountName: 'other', expectedChatId: '-707' }), { code: 'ABORTED' });
  await assert.rejects(targets.remove({ id, expectedAccountName: 'reader', expectedChatId: '-808' }), { code: 'ABORTED' });
  await assert.rejects(targets.remove({ id, expectedAccountName: 'reader', expectedChatId: '' }), { code: 'ABORTED' });
  assert.deepEqual((await targets.list()).targets, beforeRemoval);
  assert.deepEqual(await targets.remove({ id, expectedAccountName: 'reader', expectedChatId: '-707' }), { id, status: 'removing' });
  await assert.rejects(targets.remove({ id, expectedAccountName: 'other' }), { code: 'ABORTED' });
  assert.deepEqual(await targets.remove({ id }), { id, status: 'removing' });
  assert.equal(await targets.processNext(), false);
  assert.deepEqual((await targets.list()).targets.map(row => [row.accountName,row.status]), [['other','already_member'],['reader','removing']]);
  await assert.rejects(targets.add({ reference: '@club' }), { code: 'FAILED_PRECONDITION' });
  online = [reader];
  assert.equal(capture.canRead(reader.accountName, reader.userId, peer.chatId), false);
  assert.equal(await targets.processNext(), true);
  assert.deepEqual(attempts, ['-707']);
  assert.equal(capture.canRead(reader.accountName, reader.userId, peer.chatId), true);
  assert.deepEqual(await targets.remove({ id }), { id,status:'removed' });
  await memberships.replace('reader','11',[peer,owned], oldScan);
  assert.deepEqual((await memberships.list({ accountName:'reader' })).memberships.map(m => m.chatId), ['-808']);
  assert.equal((await memberships.list({ accountName:'other' })).memberships.length, 2);
  const departure = { accountName: 'reader', chatId: '-808', expectedUserId: reader.userId };
  const stale = { ...departure, expectedUserId: other.userId };
  await assert.rejects(targets.remove({ accountName: 'reader', chatId: '-808' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(targets.remove(stale), { code: 'ABORTED' });
  const planned = await targets.remove(departure);
  assert.equal(planned.status, 'removing');
  assert.deepEqual(await targets.remove(departure), planned);
  await assert.rejects(targets.remove(stale), { code: 'ABORTED' });
  assert.equal(await targets.processNext(), true);
  assert.equal((await targets.list()).targets.find(row => row.id === planned.id).failureReason, 'owner');
  await assert.rejects(targets.remove({ id: planned.id, expectedAccountName: 'other' }), { code: 'ABORTED' });
  await assert.rejects(targets.remove(stale), { code: 'ABORTED' });
  assert.equal((await targets.list()).targets.find(row => row.id === planned.id).status, 'remove_failed');

  const pending = await pool.query(`INSERT INTO telegram_join_targets (account,target_kind,target_value,status,approval_check_failed)
    VALUES ('reader','invite_hash','Await','failed',true) RETURNING id`);
  const approvalId = pending.rows[0].id;
  await targets.remove({ id: approvalId });
  assert.equal(await targets.processNext(), true);
  assert.equal((await targets.list()).targets.find(row => row.id === approvalId).status, 'removing');
  approved = true;
  await pool.query('UPDATE telegram_target_removals SET next_attempt_at=now() WHERE id=$1',[approvalId]);
  assert.equal(await targets.processNext(), true);
  assert.equal(attempts.at(-1), '-909');
  await removeSessionData(pool, 'reader', ['other']);
  assert.equal((await targets.list()).targets.some(row => row.chatId === '-808' && row.status === 'pending'), false);
  // The current snapshot and a previous failed job can have different owners.
  await memberships.replace('reader', '13', [owned]);
  await assert.rejects(targets.remove(departure), { code: 'ABORTED' });
  await assert.rejects(targets.remove({ ...departure, expectedUserId: '13' }), { code: 'ABORTED' });
  assert.equal((await targets.list()).targets.find(row => row.id === planned.id).status, 'remove_failed');
  const target = await targets.add({ reference:'@new_group' });
  assert.equal(target.accountName, '');
  await pool.query("UPDATE telegram_join_targets SET account='other',chat_id=-1001,status='joined' WHERE id=$1", [target.id]);
  await assert.rejects(targets.remove({ id:target.id, expectedAccountName:target.accountName }), { code:'ABORTED' });
  assert.equal((await targets.list()).targets.find(row => row.id===target.id).status, 'joined');
  const pendingTarget = await targets.add({ reference:'@cancel_me' });
  assert.deepEqual(await targets.remove({ id:pendingTarget.id, expectedAccountName:'' }), { id:pendingTarget.id,status:'removed' });
  assert.equal((await targets.list()).targets.some(row => row.id===pendingTarget.id), false);
});
