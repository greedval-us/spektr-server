import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { reconcileRemovedJoin } from '../src/modules/targets/infrastructure/postgres/target-removals/reconciliation.js';
import { createTargetService } from '../src/db/targets.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const reader = { accountName: 'reader', userId: '11' };
const other = { accountName: 'other', userId: '12' };
const chatId = '-900';

test('a failed late departure insert rolls back the alias deletion on the locked connection', async () => {
  const error = new Error('write failed');
  const commands = [];
  const stale = { id: '7', account: 'reader', telegram_user_id: '11', status: 'joining',
    target_kind: 'invite_hash', target_value: 'Alias', same_account: true, wanted: false,
    title: 'Group', withdrawal: '2026-01-01T00:00:00Z' };
  const client = { async query(sql) {
    const command = sql.trim().split(/\s+/)[0];
    commands.push(command);
    if (command === 'SELECT') return { rows: commands.length === 1 ? [stale] : [] };
    if (command === 'INSERT') throw error;
  } };
  await assert.rejects(reconcileRemovedJoin(client, '7', chatId, 'joined', true), cause => cause === error);
  assert.deepEqual(commands, ['SELECT', 'BEGIN', 'DELETE', 'SELECT', 'INSERT', 'ROLLBACK']);
});

async function fixture(t) {
  const schema = 'test_late_alias_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  await pool.query(`INSERT INTO telegram_accounts (account,telegram_user_id,accepts_joins)
    VALUES ('reader',11,true),('other',12,true)`);
  const memberships = createMembershipStore(pool);
  await memberships.replace('reader', '11', [{ chatId, username: 'group_with_alias', title: 'Group', kind: 'group' }]);
  const state = { online: [reader], alreadyMember: false, approved: false, joined: [], left: [] };
  const queue = createTargetService({ pool, monitor: {
    connectedSessions: () => state.online,
    targetAccount(name) {
      return {
        userId: state.online.find(session => session.accountName === name).userId,
        inspect: async () => state.approved ? { status: 'joined', chatId } : { status: 'not_joined', chatId: '' },
        join: async () => {
          state.joined.push(name);
          return { status: 'joined', chatId, alreadyMember: state.alreadyMember };
        },
        leaveGroup: async id => { assert.equal(id, chatId); state.left.push(name); return 'left'; },
      };
    },
  } });
  return { pool, queue, state };
}

const options = { skip: !databaseUrl && 'Set TEST_DATABASE_URL to run private alias reconciliation' };
for (const scenario of [
  { name: 'the same account joins', session: reader, leave: true },
  { name: 'a new account joins for the obsolete queue entry', session: other, leave: true },
  { name: 'Telegram reports the other account already belonged', session: other, alreadyMember: true },
  { name: 'the other account has an independent membership target', session: other, wanted: true },
  { name: 'a previous approval first identifies the peer', session: reader, approval: true, leave: true },
]) {
  test('an opaque invite reveals the removed peer when ' + scenario.name, options, async t => {
    const { pool, queue, state } = await fixture(t);
    const { rows: [original] } = await pool.query(`INSERT INTO telegram_join_targets
      (account,target_kind,target_value,status,chat_id) VALUES ('reader','invite_hash','First','joined',$1) RETURNING id`, [chatId]);
    const alias = await queue.add({ reference: 't.me/+UnidentifiedSecond' });
    if (scenario.wanted) await pool.query(`INSERT INTO telegram_join_targets
      (account,target_kind,target_value,status,chat_id) VALUES ('other','username','independent','already_member',$1)`, [chatId]);
    await queue.remove(original);
    assert.equal(await queue.processNext(), true);
    assert.deepEqual(state.left, ['reader']);
    state.online = [scenario.session];
    state.alreadyMember = scenario.alreadyMember === true;
    if (scenario.approval) {
      await pool.query(`UPDATE telegram_join_targets SET account='reader',status='awaiting_approval',
        assigned_from_queue_at=clock_timestamp() WHERE id=$1`, [alias.id]);
      state.approved = true;
    }
    assert.equal(await queue.processNext(), true);
    assert.deepEqual(state.joined, scenario.approval ? [] : [scenario.session.accountName]);
    assert.equal(await queue.processNext(), scenario.leave === true);
    assert.deepEqual(state.left, scenario.leave ? ['reader', scenario.session.accountName] : ['reader']);
    const { targets } = await queue.list();
    assert.deepEqual(targets.map(row => row.reference), scenario.wanted ? ['@independent'] : []);
  });
}

test('import checks the peer found in a snapshot even when its pending departure only has a chat ID', options, async t => {
  const { queue, state } = await fixture(t);
  state.online = [];
  await queue.remove({ accountName: 'reader', chatId, expectedUserId: reader.userId });
  await assert.rejects(queue.add({ reference: '@group_with_alias' }), { code: 'FAILED_PRECONDITION' });
  assert.deepEqual((await queue.list()).targets.map(row => row.status), ['removing']);
  state.online = [reader];
  assert.equal(await queue.processNext(), true);
  assert.deepEqual((await queue.list()).targets, []);
});
