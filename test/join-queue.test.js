import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { joinWorkerSchedule } from '../src/config/telegram.js';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { listSessionInfo, setSessionParticipation } from '../src/modules/sessions/infrastructure/postgres/participation.js';
import { createTargetService } from '../src/db/targets.js';
import { createJoinWorker } from '../src/modules/targets/application/join-worker.js';
import { Api } from 'teleproto';
import { RPCMessageToError } from 'teleproto/errors';
import { createTargetMembership } from '../src/modules/targets/infrastructure/telegram/targets.js';

test('worker coalesces wake-ups, drains an active operation on stop, and leaves the queue idle afterwards', async () => {
  const release = Promise.withResolvers();
  let calls = 0;
  const worker = createJoinWorker({ targets: {
    async processNext() { calls++; await release.promise; return true; },
  } });
  worker.start();
  worker.start();
  await delay(20);
  worker.wake();
  worker.wake();
  assert.equal(calls, 1);
  let stopped = false;
  const stopping = worker.stop().then(() => { stopped = true; });
  await delay(10);
  assert.equal(stopped, false);
  release.resolve();
  await stopping;
  worker.wake();
  await delay(10);
  assert.equal(calls, 1);
});

test('the default worker preserves the dispatch gap despite a burst of imports', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const dispatched = [];
  const worker = createJoinWorker({ targets: {
    async processNext() { dispatched.push(Date.now()); return true; },
  } });
  t.after(() => worker.stop());
  worker.start();
  t.mock.timers.tick(0);
  await flush();
  for (let i = 0; i < 300; i++) worker.wake();
  t.mock.timers.tick(joinWorkerSchedule.dispatchGapMs - 1);
  await flush();
  assert.deepEqual(dispatched, [1000]);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(dispatched, [1000, 1000 + joinWorkerSchedule.dispatchGapMs]);
});

test('explicit zero gap drains a bounded batch and yields before continuing', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let calls = 0;
  const worker = createJoinWorker({ dispatchGapMs: 0, batchSize: 3, targets: {
    async processNext() { calls++; return true; },
  } });
  t.after(() => worker.stop());
  worker.start();
  t.mock.timers.tick(0);
  await flush();
  assert.equal(calls, 3);
  t.mock.timers.tick(joinWorkerSchedule.busyPollMs - 1);
  await flush();
  assert.equal(calls, 3);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls, 6);
});

const databaseUrl = process.env.TEST_DATABASE_URL;

function databaseTest(name, run) {
  test(name, { skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the distribution test' }, async () => {
    const schema = 'spektr_queue_' + randomUUID().replaceAll('-', '');
    const admin = createPool(databaseUrl);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const pool = createPool(url.toString());
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await migrate(pool);
      await run(pool);
    } finally {
      await pool.end();
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
}

function fixture(pool, options) {
  const online = new Map();
  const members = new Map();
  const outcomes = new Map();
  const submissions = [];
  const monitor = {
    connectedSessions: () => Array.from(online, ([accountName, userId]) => ({ accountName, userId })),
    targetAccount(accountName) {
      return {
        userId: online.get(accountName),
        async inspect({ value }) {
          const chatId = members.get(accountName + ':' + value);
          return { status: chatId ? 'joined' : 'not_joined', chatId: chatId || '' };
        },
        async join({ value }, beforeJoin) {
          if (beforeJoin && !await beforeJoin()) return { status: 'deferred' };
          submissions.push([accountName, value]);
          const reply = outcomes.get(value);
          if (reply) return reply(accountName);
          const chatId = '-' + (1000 + submissions.length);
          members.set(accountName + ':' + value, chatId);
          return { status: 'joined', chatId };
        },
      };
    },
  };
  return { online, monitor, members, outcomes, submissions, service: () => createTargetService({ pool, monitor, ...options }) };
}

databaseTest('a large queue waits for persisted account pacing while existing approvals are checked', async pool => {
  const { online, members, outcomes, submissions, service } = fixture(pool, { joinAttemptIntervalSeconds: 4500 });
  online.set('alpha', '91');
  online.set('beta', '92');
  const queue = service();
  const approval = await queue.add({ reference: '@paced_approval' });
  outcomes.set('paced_approval', () => ({ status: 'awaiting_approval', chatId: '-552' }));
  await pool.query(`INSERT INTO telegram_join_targets (target_kind, target_value)
    SELECT 'username', 'bulk_' || n FROM generate_series(1, 1000) AS n`);
  assert.equal(await queue.processNext(), true);
  assert.equal(await queue.processNext(), true);
  assert.deepEqual(submissions, [['alpha', 'paced_approval'], ['beta', 'bulk_1']]);

  const restarted = service();
  assert.equal(await restarted.processNext(), false);
  const { rows } = await pool.query(`SELECT telegram_user_id, next_attempt_at > now() + interval '74 minutes' AS waiting
    FROM telegram_join_pacing ORDER BY telegram_user_id`);
  assert.deepEqual(rows, [{ telegram_user_id: '91', waiting: true }, { telegram_user_id: '92', waiting: true }]);

  members.set('alpha:paced_approval', '-552');
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [approval.id]);
  assert.equal(await restarted.processNext(), true);
  assert.equal(await restarted.processNext(), false);
  assert.equal(submissions.length, 2);
  const { rows: [approved] } = await pool.query('SELECT status FROM telegram_join_targets WHERE id = $1', [approval.id]);
  assert.equal(approved.status, 'joined');

  await pool.query("UPDATE telegram_join_pacing SET next_attempt_at = now() - interval '1 second' WHERE telegram_user_id = 91");
  assert.equal(await restarted.processNext(), true);
  assert.deepEqual(submissions.at(-1), ['alpha', 'bulk_2']);
  assert.equal(await restarted.processNext(), false);
});

databaseTest('a join attempt reserves the Telegram identity even when the transport fails', async pool => {
  const { online, outcomes, submissions, service } = fixture(pool, { joinAttemptIntervalSeconds: 4500 });
  online.set('alpha', '93');
  const queue = service();
  const first = await queue.add({ reference: '@paced_failure' });
  const second = await queue.add({ reference: '@paced_second' });
  outcomes.set('paced_failure', () => { throw Object.assign(new Error(), { code: 'UNAVAILABLE' }); });
  await assert.rejects(queue.join({ id: first.id, accountName: 'alpha' }), { code: 'UNAVAILABLE' });
  await service().join({ id: second.id, accountName: 'alpha' });
  assert.deepEqual(submissions, [['alpha', 'paced_failure']]);
});

databaseTest('idle distribution reconciles shared chats, keeps creators and assigned members, and verifies the survivor', async pool => {
  const sessions = [{ accountName: 'alpha', userId: '17' }, { accountName: 'beta', userId: '18' }];
  const groups = ['-71', '-72', '-73'].map(chatId => ({ chatId, title: chatId, username: '', kind: 'group' }));
  const live = { alpha: new Set(['-71', '-72', '-73']), beta: new Set(['-71', '-72']) };
  const store = createMembershipStore(pool);
  for (const { accountName, userId } of sessions) {
    await pool.query('INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ($1,$2)', [accountName,userId]);
    await store.replace(accountName, userId, groups);
  }
  await pool.query(`INSERT INTO telegram_join_targets(target_kind,target_value,chat_id,account,status)
    VALUES ('username','g71',-71,'alpha','joined'), ('username','g72',-72,'beta','joined'),
    ('username','g73',-73,'beta','joined')`);
  const exits = [];
  const scanBeforeExit = await store.identify('alpha', '17');
  const monitor = { connectedSessions: () => sessions, targetAccount(name) {
    return { userId: sessions.find(s => s.accountName === name).userId,
      hasMembership: async chatId => live[name].has(chatId),
      async leaveGroup(id, confirm) {
        if (!live[name].has(id)) return 'absent';
        if (name === 'beta' && id === '-71') return 'owner';
        if (await confirm() === false) return 'retained';
        exits.push([name,id]);
        live[name].delete(id);
        return 'left';
      } };
  } };
  await createTargetService({ pool, monitor }).processNext();
  assert.deepEqual(exits, []);
  const queue = createTargetService({ pool, monitor, sharedChatIds: groups.map(group => group.chatId) });
  for (let i = 0; i < 6; i++) await Promise.all([queue.processNext(), queue.processNext()]);
  assert.deepEqual(exits.sort(), [['alpha','-71'], ['alpha','-72']]);
  assert.deepEqual([...live.alpha], ['-73']);
  await store.replace('alpha', '17', groups, scanBeforeExit);
  assert.deepEqual((await pool.query('SELECT chat_id, account FROM telegram_join_targets ORDER BY target_value')).rows,
    [{ chat_id: '-71', account: 'beta' }, { chat_id: '-72', account: 'beta' }, { chat_id: '-73', account: 'alpha' }]);
  assert.deepEqual((await pool.query('SELECT account, chat_id FROM telegram_memberships ORDER BY chat_id DESC')).rows,
    [{ account: 'beta', chat_id: '-71' }, { account: 'beta', chat_id: '-72' }, { account: 'alpha', chat_id: '-73' }]);
});

databaseTest('an offline keeper or failed Telegram verification preserves both sessions and backs off', async pool => {
  const chat = { chatId: '-91', title: 'Shared', username: '', kind: 'channel' };
  const members = [{ accountName: 'first', userId: '11' }, { accountName: 'second', userId: '12' }];
  const store = createMembershipStore(pool);
  for (const s of members) {
    await pool.query('INSERT INTO telegram_accounts(account, telegram_user_id) VALUES ($1,$2)', [s.accountName,s.userId]);
    await store.replace(s.accountName,s.userId,[chat]);
  }
  let online = [members[1]], attempts = 0, exits = 0;
  const monitor = { connectedSessions: () => online, targetAccount(name) {
    return { userId: members.find(s => s.accountName === name).userId,
      async hasMembership(id) {
        assert.equal(id, chat.chatId);
        attempts++;
        throw Object.assign(new Error('Wait'), { code: 'RESOURCE_EXHAUSTED', retryable: true, retryAfterSeconds: 300 });
      },
      async leaveGroup(id, verify) {
        if (await verify() === false) return 'retained';
        exits++;
        return 'left';
      } };
  } };
  const sharedChatRetryMs = 175_432;
  const queue = createTargetService({ pool, monitor, sharedChatRetryMs, sharedChatIds: [chat.chatId] });
  assert.equal(await queue.processNext(), false);
  online = members;
  const { rows: [{ started }] } = await pool.query('SELECT now() AS started');
  await assert.rejects(queue.processNext(), { code: 'RESOURCE_EXHAUSTED' });
  assert.equal((await pool.query(`SELECT account FROM telegram_memberships
    WHERE conflict_retry_at - $2 * interval '1 millisecond' BETWEEN $1::timestamptz AND now()`,
  [started, sharedChatRetryMs])).rowCount, 2);
  assert.equal(await queue.processNext(), false);
  assert.equal(attempts, 1);
  assert.equal(exits, 0);
  assert.deepEqual((await pool.query('SELECT account FROM telegram_accounts WHERE join_blocked_until>now()')).rows, [{ account: 'first' }]);
  assert.equal((await pool.query('SELECT * FROM telegram_memberships')).rowCount, 2);
});

databaseTest('a changed keeper during an absent member check cannot take over a shared chat', async pool => {
  const chat = { chatId: '-92', title: 'Shared', username: '', kind: 'group' };
  const members = [{ accountName: 'first', userId: '11' }, { accountName: 'second', userId: '12' }];
  const store = createMembershipStore(pool);
  for (const { accountName, userId } of members) {
    await pool.query('INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ($1,$2)', [accountName,userId]);
    await store.replace(accountName, userId, [chat]);
  }
  await pool.query(`INSERT INTO telegram_join_targets(target_kind,target_value,chat_id,account,status)
    VALUES ('username','primary',-92,'first','joined'), ('username','alias',-92,'second','already_member')`);
  let keeperId = '11';
  const monitor = {
    connectedSessions: () => members,
    targetAccount(name) {
      if (name === 'second') return { userId: '12', leaveGroup: async () => 'absent' };
      return { userId: keeperId, async hasMembership(id) { keeperId = '99'; return id === chat.chatId; } };
    },
  };
  await createTargetService({ pool, monitor, sharedChatIds: [chat.chatId] }).processNext();
  assert.equal(keeperId, '99');
  assert.equal((await pool.query("SELECT account FROM telegram_join_targets WHERE target_value='alias'")).rows[0].account, 'second');
  assert.equal((await pool.query('SELECT * FROM telegram_memberships')).rowCount, 2);
});

databaseTest('an opaque outstanding application prevents another account from joining a possible alias', async pool => {
  const { online, service, submissions } = fixture(pool);
  online.set('alpha','11');
  online.set('beta','12');
  await pool.query("INSERT INTO telegram_accounts(account,telegram_user_id,accepts_joins) VALUES ('alpha',11,true),('beta',12,true)");
  await pool.query(`INSERT INTO telegram_join_targets(target_kind,target_value,account,status,next_join_at)
    VALUES ('invite_hash','UnknownPeer','beta','awaiting_approval',now()+interval '1 hour')`);
  const queue = service();
  const added = await queue.add({ reference: 'https://t.me/+AnotherInvite' });
  await queue.join({ id: added.id, accountName: 'alpha' });
  assert.deepEqual(submissions, []);
  await queue.processNext();
  assert.deepEqual(submissions, [['beta','AnotherInvite']]);
});

databaseTest('stores actionable private invite errors from Telegram without retrying permanent failures', async pool => {
  const reader = { accountName: 'reader', userId: '17' };
  const outcomes = new Map([['Expired', 'INVITE_HASH_EXPIRED'], ['Paid', 'STARS_PAYMENT_REQUIRED'], ['Full', 'USERS_TOO_MUCH']]);
  const membership = createTargetMembership(request => {
    assert.ok(request instanceof Api.messages.CheckChatInvite);
    throw RPCMessageToError({ errorCode: 400, errorMessage: outcomes.get(request.hash) }, request);
  });
  const monitor = { connectedSessions: () => [reader], targetAccount: () => ({ ...membership, userId: reader.userId }) };
  const service = createTargetService({ pool, monitor });
  for (const hash of outcomes.keys()) await service.add({ reference: 'https://t.me/+' + hash });
  for (let index = 0; index < outcomes.size; index++) assert.equal(await service.processNext(), true);
  assert.equal(await service.processNext(), false);
  const { targets } = await service.list();
  assert.deepEqual(targets.map(t => [t.status, t.failureReason]), [
    ['failed', 'group_full'], ['failed', 'payment_required'], ['failed', 'expired_invite'],
  ]);
});

databaseTest('session pages separate confirmed memberships from waiting assignments before pagination', async pool => {
  const targets = createTargetService({ pool });
  await pool.query("INSERT INTO telegram_accounts (account, telegram_user_id) VALUES ('alpha', 11), ('beta', 22)");
  await pool.query(`
    INSERT INTO telegram_join_targets (target_kind, target_value, account, status, chat_id) VALUES
      ('username', 'old_joined', 'alpha', 'joined', -11),
      ('username', 'assigned', 'alpha', 'assigned', NULL),
      ('username', 'joining', 'alpha', 'joining', NULL),
      ('username', 'other_joined', 'beta', 'joined', -22),
      ('username', 'new_joined', 'alpha', 'joined', -33),
      ('username', 'other_waiting', 'beta', 'assigned', NULL),
      ('username', 'approval', 'alpha', 'awaiting_approval', NULL),
      ('username', 'denied', 'alpha', 'failed', NULL),
      ('username', 'unassigned', NULL, 'pending', NULL)`);
  const page = (category, beforeId) => targets.listSession({ accountName: 'alpha', category, beforeId, limit: 2 });
  const joined = await page('joined');
  assert.deepEqual(joined.targets.map(row => row.reference), ['@new_joined', '@old_joined']);
  assert.equal(joined.nextBeforeId, '');
  const first = await page('waiting');
  assert.deepEqual(first.targets.map(row => row.reference), ['@approval', '@joining']);
  assert.equal(first.nextBeforeId, first.targets[1].id);
  const last = await page('waiting', first.nextBeforeId);
  assert.deepEqual(last.targets.map(row => row.reference), ['@assigned']);
  assert.equal(last.nextBeforeId, '');

  await pool.query("UPDATE telegram_join_targets SET status = 'joined', chat_id = -44 WHERE target_value = 'approval'");
  assert.equal((await page('joined')).targets[0].reference, '@approval');
  assert.deepEqual((await page('waiting')).targets.map(row => row.reference), ['@joining', '@assigned']);
});

databaseTest('distribution survives restart, balances membership loads and excludes paused, changed or unclean accounts', async pool => {
  const { online, service, submissions } = fixture(pool);
  const initial = service();
  for (let i = 0; i < 10; i++) await initial.add({ reference: '@group_' + i });
  assert.equal(await initial.processNext(), false);
  assert.ok((await initial.list()).targets.every(t => t.status === 'pending'));
  await pool.query(`
    INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
    VALUES ('paused', 91, false), ('cleanup', 92, true), ('replaced', 93, true)`);
  await pool.query("INSERT INTO telegram_cleanup_runs (account, status, finished_at) VALUES ('cleanup','partial',now())");
  for (const [name, id] of [['c','3'], ['a','1'], ['b','2'], ['paused','91'], ['cleanup','92'], ['replaced','94']]) {
    online.set(name, id);
  }
  const restarted = service();
  for (let i = 0; i < 10; i++) assert.equal(await restarted.processNext(), true);
  assert.equal(await restarted.processNext(), false);
  assert.deepEqual(submissions.map(([name]) => name), ['a','b','c','a','b','c','a','b','c','a']);
  assert.equal(new Set(submissions.map(([, reference]) => reference)).size, 10);
  assert.ok((await initial.list()).targets.every(t => t.status === 'joined'));
});

databaseTest('the operator can resume after a terminal cleanup, and each new cleanup requires a new decision', async pool => {
  const { online, monitor, service, submissions } = fixture(pool);
  const queue = service();
  const accountName = 'reader';
  online.set(accountName, '91');
  await pool.query("INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ('reader', 91, true)");
  const summaries = () => listSessionInfo(pool, [accountName], monitor.connectedSessions());
  for (const status of ['partial', 'failed']) {
    await pool.query("INSERT INTO telegram_cleanup_runs (account, status, finished_at) VALUES ($1, $2, now())", [accountName, status]);
    const target = await queue.add({ reference: '@group_' + status });
    assert.equal((await summaries())[0].acceptsJoins, false);
    assert.equal(await queue.processNext(), false);
    const updated = await setSessionParticipation(pool, monitor, { accountName, expectedUserId: '91', enabled: true });
    assert.equal(updated.acceptsJoins, true);
    assert.equal(await queue.processNext(), true);
    const completed = (await queue.list()).targets.find(row => row.id === target.id);
    assert.deepEqual([completed.accountName, completed.status], [accountName, 'joined']);
    const latest = (await pool.query('SELECT status, joins_resumed_at FROM telegram_cleanup_runs ORDER BY id DESC LIMIT 1')).rows[0];
    assert.equal(latest.status, status);
    assert.ok(latest.joins_resumed_at);
  }
  assert.deepEqual(submissions, [[accountName, 'group_partial'], [accountName, 'group_failed']]);
});

databaseTest('a flood wait blocks all calls on the assigned account, while approvals are checked without resubmitting', async pool => {
  const { online, members, outcomes, submissions, service, monitor } = fixture(pool);
  online.set('a', '1');
  online.set('b', '2');
  const queue = service();
  const slow = await queue.add({ reference: '@after_wait' });
  const moderated = await queue.add({ reference: '@moderated_group' });
  const lookup = monitor.targetAccount;
  monitor.targetAccount = name => {
    const account = lookup(name);
    return { ...account, async inspect(ref) {
      const result = await account.inspect(ref);
      return ref.value === 'moderated_group' ? { ...result, chatId: '-252' } : result;
    } };
  };
  outcomes.set('after_wait', () => {
    throw Object.assign(new Error(), { code: 'RESOURCE_EXHAUSTED', retryable: true, retryAfterSeconds: 7200 });
  });
  outcomes.set('moderated_group', () => ({ status: 'awaiting_approval', chatId: '' }));
  await queue.processNext();
  const block = await pool.query("SELECT join_blocked_until > now() + interval '119 minutes' AS honored FROM telegram_accounts WHERE account = 'a'");
  assert.equal(block.rows[0].honored, true);
  await assert.rejects(queue.join({ id: slow.id, accountName: 'a' }), { code: 'RESOURCE_EXHAUSTED' });
  await queue.processNext();
  assert.deepEqual(submissions, [['a','after_wait'], ['b','moderated_group']]);
  await pool.query("UPDATE telegram_join_targets SET next_join_at = now() - interval '1 minute'");
  assert.equal(await service().processNext(), true);
  assert.equal(await service().processNext(), false);
  assert.equal(submissions.length, 2);
  members.set('b:moderated_group', '-252');
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [moderated.id]);
  await queue.processNext();
  assert.equal((await queue.list()).targets.find(t => t.id === moderated.id).status, 'joined');
  await pool.query("UPDATE telegram_accounts SET join_blocked_until = now() WHERE account = 'a'");
  outcomes.delete('after_wait');
  await queue.processNext();
  assert.deepEqual(submissions.at(-1), ['a','after_wait']);
  assert.equal(submissions.length, 3);
});

databaseTest('only an expired and unstarted offline or paused reservation moves to another session', async pool => {
  const { online, submissions, service } = fixture(pool);
  online.set('new', '1');
  online.set('paused', '2');
  const queue = service();
  await pool.query(`
    INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins, join_blocked_until, join_capacity_reached)
    VALUES ('paused',2,false,NULL,false), ('offline',3,true,NULL,false), ('waiting',4,true,now() + interval '1 hour',false),
      ('full',5,false,NULL,true)`);
  for (const [name, account, status, due] of [
    ['paused_move','paused','assigned',true], ['offline_move','offline','assigned',true],
    ['reserved','offline','assigned',false], ['submitted','offline','joining',true],
    ['moderated','offline','awaiting_approval',true], ['blocked','waiting','assigned',true], ['at_limit','full','assigned',true],
  ]) {
    await pool.query(`
      INSERT INTO telegram_join_targets (target_kind, target_value, account, status, next_join_at)
      VALUES ('username', $1, $2, $3, now() + CASE WHEN $4::boolean THEN -1 ELSE 1 END * interval '1 minute')`,
      [name, account, status, due]);
  }
  assert.equal(await queue.processNext(), true);
  assert.equal(await queue.processNext(), true);
  assert.equal(await queue.processNext(), false);
  assert.deepEqual(submissions, [['new','paused_move'], ['new','offline_move']]);
});

databaseTest('concurrent workers and an expired reservation send one request; transient errors back off and denials are final', async pool => {
  const { online, outcomes, submissions, service } = fixture(pool);
  online.set('one', '1');
  const queue = service();
  const item = await queue.add({ reference: '@single_flight' });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  outcomes.set('single_flight', async () => {
    entered.resolve();
    await release.promise;
    throw Object.assign(new Error(), { code: 'UNAVAILABLE', retryable: true });
  });
  const first = queue.processNext();
  try {
    await Promise.race([entered.promise, first]);
    await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [item.id]);
    await service().processNext();
    assert.equal(submissions.length, 1);
  } finally {
    release.resolve();
    await first;
  }
  const retry = await pool.query('SELECT join_failures, next_join_at > now() AS deferred FROM telegram_join_targets WHERE id = $1', [item.id]);
  assert.deepEqual(retry.rows[0], { join_failures: 1, deferred: true });
  assert.equal(await queue.processNext(), false);
  outcomes.set('single_flight', () => { throw Object.assign(new Error(), { code: 'PERMISSION_DENIED', retryable: false }); });
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [item.id]);
  await service().processNext();
  assert.equal((await queue.list()).targets[0].status, 'failed');
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [item.id]);
  assert.equal(await queue.processNext(), false);
  assert.equal(submissions.length, 2);
});

databaseTest('inspection failures back off before assignment and an explicit retry keeps the original session', async pool => {
  let failure = { code: 'UNAVAILABLE', retryable: true };
  const inspected = [];
  const joined = [];
  const online = [{ accountName: 'reader', userId: '42' }];
  const monitor = {
    connectedSessions: () => online,
    targetAccount(accountName) {
      return {
        userId: online.find(session => session.accountName === accountName).userId,
        async inspect() {
          inspected.push(accountName);
          if (failure) throw Object.assign(new Error('sensitive'), failure);
          return { status: 'not_joined', chatId: '-4142' };
        },
        async join() { joined.push(accountName); return { status: 'joined', chatId: '-4142' }; },
      };
    },
  };
  const queue = createTargetService({ pool, monitor });
  const { id } = await queue.add({ reference: '@recover_later' });
  const state = async () => (await queue.list()).targets[0];
  const makeDue = () => pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [id]);
  await queue.processNext();
  let row = await state();
  assert.deepEqual([row.status, row.attemptCount, row.failureReason], ['pending', 1, 'temporary']);
  assert.ok(Date.parse(row.nextAttemptAt) > Date.now());
  assert.equal(await queue.processNext(), false);
  failure = { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 120, retryable: true };
  await makeDue();
  await queue.processNext();
  row = await state();
  assert.deepEqual([row.attemptCount, row.failureReason], [2, 'telegram_wait']);
  assert.ok(Date.parse(row.nextAttemptAt) > Date.now() + 110000);
  online.push({ accountName: 'secondary', userId: '43' });
  assert.equal(await queue.processNext(), false);
  assert.deepEqual(inspected, ['reader','reader']);
  failure = { code: 'NOT_FOUND', retryable: false };
  await pool.query("UPDATE telegram_accounts SET join_blocked_until = now() WHERE account = 'reader'");
  await makeDue();
  await queue.processNext();
  row = await state();
  assert.deepEqual([row.status, row.failureReason, row.accountName, row.nextAttemptAt],
    ['failed', 'invalid_link', 'reader', undefined]);
  assert.equal(await queue.processNext(), false);
  assert.deepEqual(joined, []);
  failure = null;
  const retried = await queue.retry({ id });
  assert.deepEqual([retried.id, retried.accountName, retried.failureReason], [id, 'reader', undefined]);
  online.shift();
  assert.equal(await queue.processNext(), false);
  online.push({ accountName: 'reader', userId: '42' });
  await queue.processNext();
  assert.deepEqual(joined, ['reader']);
  assert.equal((await state()).status, 'joined');
});

databaseTest('upgrading requeues historical failures once and only polls applications already sent', async pool => {
  const { online, service, outcomes, submissions, members } = fixture(pool);
  online.set('reader', '4');
  const queue = service();
  // This is a data-only migration. Seed the pre-upgrade queue, then run the actual startup migrator.
  await pool.query("DELETE FROM schema_migrations WHERE filename = '017_retry_failed_joins.sql'");
  await pool.query("INSERT INTO telegram_accounts (account,telegram_user_id,accepts_joins) VALUES ('reader',4,true)");
  await pool.query(`INSERT INTO telegram_join_targets
    (target_kind,target_value,account,status,chat_id,failure_reason,join_failures,next_join_at) VALUES
    ('username','old_public','reader','failed',NULL,'failed',3,now() + interval '1 day'),
    ('invite_hash','OldInvite',NULL,'failed',NULL,NULL,2,now() + interval '1 day'),
    ('username','moderated','reader','awaiting_approval',-44,'temporary',2,now() + interval '1 day'),
    ('username','poll_error','reader','failed',-45,'restricted',1,now()),
    ('username','previously_joined','reader','joined',-46,NULL,0,now())`);
  await pool.query("UPDATE telegram_join_targets SET approval_check_failed=true WHERE target_value='poll_error'");
  await pool.query("UPDATE telegram_join_targets SET approval_requested_at=now() - interval '1 hour' WHERE target_value='moderated'");
  const waitingRecord = () => pool.query("SELECT * FROM telegram_join_targets WHERE target_value='moderated'").then(result => result.rows[0]);
  const waitingBefore = await waitingRecord();
  await migrate(pool);
  assert.deepEqual(await waitingRecord(), waitingBefore);
  const targetStates = async () => new Map((await queue.list()).targets.map(row => [row.reference, row]));
  const restored = await targetStates();
  assert.equal(restored.get('@old_public').accountName, 'reader');
  assert.equal(restored.get('https://t.me/+OldInvite').status, 'pending');
  assert.equal(restored.get('@poll_error').status, 'awaiting_approval');
  assert.equal(restored.get('@previously_joined').status, 'joined');

  members.set('reader:moderated', '-44');
  members.set('reader:poll_error', '-45');
  outcomes.set('OldInvite', () => { throw Object.assign(new Error(), { code: 'NOT_FOUND' }); });
  await pool.query("UPDATE telegram_join_targets SET next_join_at=now() WHERE status='awaiting_approval'");
  for (let i = 0; i < 4; i++) assert.equal(await queue.processNext(), true);
  assert.equal(await queue.processNext(), false);
  assert.deepEqual(submissions.sort(), [['reader','OldInvite'], ['reader','old_public']]);
  const results = await targetStates();
  assert.equal(results.get('@moderated').status, 'joined');
  assert.equal(results.get('@poll_error').status, 'joined');
  assert.equal(results.get('@old_public').status, 'joined');
  assert.equal(results.get('https://t.me/+OldInvite').failureReason, 'invalid_link');

  await pool.query("INSERT INTO telegram_join_targets (target_kind,target_value,status) VALUES ('username','new_error','failed')");
  await migrate(pool);
  assert.equal(await service().processNext(), false);
  const restarted = await targetStates();
  assert.equal(restarted.get('@new_error').status, 'failed');
  assert.equal(restarted.get('https://t.me/+OldInvite').status, 'failed');
  assert.equal(submissions.length, 2);
});

databaseTest('a failed approval check keeps polling without a second application; newer terminal failures stay manual', async pool => {
  const { monitor, online, service, submissions } = fixture(pool);
  online.set('reader', '4');
  await pool.query("INSERT INTO telegram_accounts (account,telegram_user_id,accepts_joins) VALUES ('reader',4,true)");
  const { rows: [approval, legacy] } = await pool.query(`INSERT INTO telegram_join_targets
    (target_kind,target_value,account,status,chat_id) VALUES
    ('username','moderated','reader','awaiting_approval',-93),('username','old_error',NULL,'failed',NULL) RETURNING id`);
  let approved = false;
  const account = monitor.targetAccount;
  monitor.targetAccount = name => ({ ...account(name), inspect: async ({ value }) => {
    if (value === 'moderated' && !approved) throw Object.assign(new Error(), { code: 'PERMISSION_DENIED' });
    return { status: value === 'moderated' ? 'joined' : 'not_joined', chatId: value === 'moderated' ? '-93' : '' };
  } });
  const queue = service();
  await queue.processNext();
  const waiting = (await queue.list()).targets.find(row => row.id === approval.id);
  assert.equal(waiting.failureReason, 'restricted');
  assert.equal(waiting.status, 'awaiting_approval');
  assert.equal(waiting.nextAttemptAt, undefined);
  assert.ok(Date.parse(waiting.nextCheckAt) > Date.now());
  assert.equal(await queue.processNext(), false);
  approved = true;
  await assert.rejects(queue.retry(approval), { code: 'FAILED_PRECONDITION' });
  await pool.query('UPDATE telegram_join_targets SET next_join_at=now() WHERE id=$1', [approval.id]);
  await queue.processNext();
  assert.deepEqual(submissions, []);
  assert.equal((await queue.retry(legacy)).status, 'pending');
  await queue.processNext();
  assert.deepEqual(submissions, [['reader','old_error']]);
  assert.ok((await queue.list()).targets.every(row => row.status === 'joined'));
});

databaseTest('a paused applicant tracks the original chat after a public name moves; only its post-request snapshot confirms approval', async pool => {
  const peer = { chatId: '-894', title: 'Moderated', username: 'moderated', kind: 'group' };
  const memberships = createMembershipStore(pool);
  const { online, monitor, outcomes, submissions, service } = fixture(pool);
  online.set('applicant', '1');
  const originalAccount = monitor.targetAccount;
  let resolvedPeer = peer.chatId;
  let joined = false;
  let inspections = 0;
  monitor.targetAccount = name => ({ ...originalAccount(name), async inspect() {
    assert.equal(name, 'applicant');
    inspections++;
    return { status: joined ? 'joined' : 'not_joined', chatId: resolvedPeer };
  } });
  outcomes.set('moderated', () => ({ status: 'awaiting_approval', chatId: peer.chatId }));
  const queue = service();
  const { id } = await queue.add({ reference: '@moderated' });
  assert.equal(await queue.processNext(), true);
  await setSessionParticipation(pool, monitor, { accountName: 'applicant', expectedUserId: '1', enabled: false });
  online.set('writer', '2');
  const state = async () => (await queue.list()).targets[0];
  await memberships.replace('writer', '2', [peer]);
  await memberships.replace('applicant', '1', [peer], '2001-01-01T00:00:00Z');
  joined = true;
  resolvedPeer = '-900';
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [id]);
  assert.equal(await queue.processNext(), true);
  const waiting = await state();
  assert.deepEqual([waiting.status, waiting.accountName, waiting.chatId], ['awaiting_approval', 'applicant', peer.chatId]);
  assert.equal(waiting.nextAttemptAt, undefined);
  assert.ok(Date.parse(waiting.nextCheckAt) > Date.now());

  // Even a post-request snapshot can be old when the worker restarts.
  await pool.query("UPDATE telegram_join_targets SET approval_requested_at=now() - interval '2 days', next_join_at=now() WHERE id=$1", [id]);
  await pool.query("UPDATE telegram_membership_snapshots SET scan_started_at=now() - interval '1 day', synced_at=now() - interval '1 day' WHERE account='applicant'");
  assert.equal(await queue.processNext(), true);
  assert.equal((await state()).status, 'awaiting_approval');

  // A newer snapshot of a different identity saved under the same name is also insufficient.
  await memberships.replace('applicant', '99', [peer]);
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [id]);
  assert.equal(await queue.processNext(), true);
  assert.equal((await state()).status, 'awaiting_approval');
  const before = inspections;
  await memberships.replace('applicant', '1', [peer]);
  assert.equal(await service().processNext(), true);
  assert.deepEqual([ (await state()).status, (await state()).chatId ], ['joined', peer.chatId]);
  assert.equal(inspections, before);
  assert.deepEqual(submissions, [['applicant', 'moderated']]);
});

databaseTest('an expired opaque invite preserves the submitted request across restarts and still observes flood waits', async pool => {
  const { monitor, online, service, submissions, outcomes } = fixture(pool);
  online.set('reader', '7');
  const account = monitor.targetAccount;
  let problem;
  let approved = false;
  let inspected = 0;
  monitor.targetAccount = name => ({ ...account(name), async inspect() {
    inspected++;
    if (problem) throw problem;
    return { status: approved ? 'joined' : 'not_joined', chatId: approved ? '-75' : '' };
  } });
  outcomes.set('Opaque', () => ({ status: 'awaiting_approval', chatId: '' }));
  const { id } = await service().add({ reference: 'https://t.me/+Opaque' });
  assert.equal(await service().processNext(), true);
  const state = async () => (await service().list()).targets[0];
  const due = () => pool.query('UPDATE telegram_join_targets SET next_join_at=now() WHERE id=$1', [id]);
  for (const [code, reason] of [['NOT_FOUND','invalid_link'], ['UNAVAILABLE','temporary'], ['RESOURCE_EXHAUSTED','telegram_wait']]) {
    problem = Object.assign(new Error(), { code, retryable: code !== 'NOT_FOUND', retryAfterSeconds: code === 'RESOURCE_EXHAUSTED' ? 3600 : undefined });
    await due();
    assert.equal(await service().processNext(), true);
    assert.deepEqual([(await state()).status, (await state()).chatId, (await state()).failureReason], ['awaiting_approval', '', reason]);
    assert.ok(Date.parse((await state()).nextCheckAt) > Date.now());
    assert.equal((await state()).nextAttemptAt, undefined);
    assert.equal(await service().processNext(), false);
  }
  const before = inspected;
  await due();
  assert.equal(await service().processNext(), false);
  assert.equal(inspected, before);
  await pool.query("UPDATE telegram_accounts SET join_blocked_until=now() WHERE account='reader'");
  problem = null;
  approved = true;
  // A second opaque reference can already own the unique peer reservation.
  await pool.query(`INSERT INTO telegram_join_targets (target_kind,target_value,account,status,chat_id)
    VALUES ('username','another_ref','reader','joined',-75)`);
  assert.equal(await service().processNext(), true);
  const completed = (await service().list()).targets.find(row => row.id === id);
  assert.deepEqual([completed.status, completed.chatId], ['already_member', '-75']);
  assert.deepEqual(submissions, [['reader','Opaque']]);
});

databaseTest('a private invite revealing a reserved peer before approval retains its identity after the invite expires', async pool => {
  const { monitor, online, service, submissions, outcomes } = fixture(pool);
  online.set('reader', '7');
  const peer = { chatId: '-77', title: 'Moderated', kind: 'group', username: '' };
  let inspectedId = '';
  const account = monitor.targetAccount;
  monitor.targetAccount = name => ({ ...account(name), async inspect() {
    assert.notEqual(inspectedId, null, 'a fresh snapshot can confirm the recorded peer without inspecting the expired invite');
    return { status: 'not_joined', chatId: inspectedId };
  } });
  const queue = service();
  outcomes.set('Peek', () => ({ status: 'awaiting_approval', chatId: '' }));
  const { id } = await queue.add({ reference: 'https://t.me/+Peek' });
  assert.equal(await queue.processNext(), true);
  await pool.query(`INSERT INTO telegram_join_targets (target_kind,target_value,account,status,chat_id)
    VALUES ('username','previous_name','reader','joined',-77)`);
  inspectedId = peer.chatId;
  await pool.query('UPDATE telegram_join_targets SET next_join_at=now() WHERE id=$1', [id]);
  assert.equal(await queue.processNext(), true);
  const state = async () => (await queue.list()).targets.find(t => t.id === id);
  assert.deepEqual([(await state()).status, (await state()).chatId], ['awaiting_approval', peer.chatId]);
  inspectedId = null;
  await createMembershipStore(pool).replace('reader', '7', [peer]);
  assert.equal(await service().processNext(), true);
  assert.deepEqual([(await state()).status, (await state()).chatId], ['already_member', peer.chatId]);
  assert.deepEqual(submissions, [['reader', 'Peek']]);
});

async function membershipFixture(pool) {
  const state = { holderOnline: false, ready: true, joins: [] };
  await pool.query(`INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
    VALUES ('writer', 11, true), ('holder', 22, false)`);
  const store = createMembershipStore(pool);
  await store.replace('writer', '11', []);
  await store.replace('holder', '22', [
    { chatId: '-451', title: 'Public channel', kind: 'channel', username: 'Known_Public' },
    { chatId: '-721', title: 'Private group', kind: 'group', username: '' },
  ]);
  const monitor = {
    connectedSessions() {
      const online = [{ accountName: 'writer', userId: '11' }];
      if (state.holderOnline) online.push({ accountName: 'holder', userId: '22' });
      return online;
    },
    targetAccount(accountName) {
      assert.ok(accountName === 'writer' || (accountName === 'holder' && state.holderOnline));
      return {
        userId: accountName === 'holder' ? '22' : '11',
        async inspect({ kind, value }) {
          const member = accountName === 'holder' && value !== 'new_public';
          const chatId = kind === 'invite_hash' ? (member ? '-721' : '')
            : value === 'new_public' ? '-901' : '-451';
          return { status: member ? 'joined' : 'not_joined', chatId };
        },
        async join({ value }) {
          state.joins.push([accountName, value]);
          return { status: 'joined', chatId: '-901' };
        },
      };
    },
  };
  const queue = createTargetService({ pool, monitor, isReadyForAssignment: () => state.ready,
    listSavedSessions: async () => ['writer', 'holder'] });
  return { queue, state, get: async id => (await queue.list()).targets.find(target => target.id === id) };
}

databaseTest('import recognizes an offline owner by username and a second public alias by chat ID before joining', async pool => {
  const { queue, state, get } = await membershipFixture(pool);
  const known = await queue.add({ reference: 't.me/KNOWN_Public' });
  assert.equal(known.status, 'already_member');
  assert.equal(known.accountName, 'holder');
  assert.equal(known.chatId, '-451');
  assert.equal((await queue.add({ reference: '@known_public' })).id, known.id);
  const alias = await queue.add({ reference: '@alternate_name' });
  await queue.processNext();
  const covered = await get(alias.id);
  assert.deepEqual([covered.status, covered.accountName, covered.chatId], ['already_member', 'holder', '-451']);
  assert.deepEqual(state.joins, []);

  state.ready = false;
  const fresh = await queue.add({ reference: '@new_public' });
  await queue.processNext();
  const waiting = await get(fresh.id);
  assert.deepEqual([waiting.status, waiting.accountName], ['pending', '']);
  assert.deepEqual(state.joins, []);
  state.ready = true;
  await queue.processNext();
  await queue.processNext();
  assert.equal((await get(fresh.id)).status, 'joined');
  assert.deepEqual(state.joins, [['writer', 'new_public']]);
});

databaseTest('an opaque invitation remains unassigned until its offline owner can confirm membership', async pool => {
  const { queue, state, get } = await membershipFixture(pool);
  const invite = await queue.add({ reference: 't.me/+SeCrEt' });
  await queue.processNext();
  const waiting = await get(invite.id);
  assert.deepEqual([waiting.status, waiting.accountName], ['pending', '']);
  assert.deepEqual(state.joins, []);

  state.holderOnline = true;
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [invite.id]);
  await queue.processNext();
  const covered = await get(invite.id);
  assert.deepEqual([covered.status, covered.accountName, covered.chatId], ['already_member', 'holder', '-721']);
  assert.deepEqual(state.joins, []);
  const { rows } = await pool.query("SELECT accepts_joins FROM telegram_accounts WHERE account = 'holder'");
  assert.equal(rows[0].accepts_joins, false);
});

databaseTest('an offline session that joined after its last empty snapshot can own an opaque invite', async pool => {
  const { queue, state, get } = await membershipFixture(pool);
  const store = createMembershipStore(pool);
  await store.replace('holder', '22', []);
  await pool.query(`INSERT INTO telegram_join_targets
    (target_kind, target_value, status, account, chat_id, membership_observed_at)
    VALUES ('username', 'just_joined', 'joined', 'holder', -721, clock_timestamp())`);
  const invite = await queue.add({ reference: 't.me/+AnotherInvite' });
  await queue.processNext();
  assert.deepEqual([(await get(invite.id)).status, (await get(invite.id)).accountName], ['pending', '']);
  assert.deepEqual(state.joins, []);
});

databaseTest('a broken dialog index allows peer-verified assignments without duplicate or uncertain joins', async pool => {
  const { createMembershipService } = await import('../src/modules/sessions/memberships.ts');
  const sessions = [{accountName:'alpha', userId:'11'}, {accountName:'beta', userId:'12'}];
  const submitted = [];
  let broken = true;
  const monitor = {
    connectedSessions: () => sessions,
    targetAccount(name) {
      return {
        userId: name === 'alpha' ? '11' : '12',
        async listMemberships() {
          if (name === 'alpha' && broken) throw Object.assign(Error(), {code:'UNAVAILABLE'});
          return [];
        },
        async inspect({value}) {
          if (name === 'alpha' && value === 'unknown_peer') throw Object.assign(Error(), {code:'UNAVAILABLE'});
          return {status: name === 'alpha' && value === 'owned_peer' ? 'joined' : 'not_joined',
            chatId: value === 'owned_peer' ? '-71' : '-72'};
        },
        async join({value}) { submitted.push([name,value]); return {status:'joined',chatId:'-72'}; },
      };
    },
  };
  let now = 0;
  const members = createMembershipService({monitor, now:()=>now, store:{
    async identify() {}, async replace() {return true;},
  }});
  try {
    for (const session of sessions) members.connected(session);
    await flush();
    now += 31000;
    members.connected(sessions[0]);
    await flush();
    assert.equal(members.isReadyForAssignment(sessions), false);
    const service = createTargetService({pool,monitor,isReadyForAssignment:members.isReadyForAssignment,
      assignmentProbes:members.assignmentProbes});
    await pool.query("INSERT INTO telegram_join_targets(target_kind,target_value) VALUES ('username','owned_peer'),('username','unknown_peer'),('username','free_peer')");
    for (let i=0;i<3;i++) await service.processNext();
    assert.deepEqual(submitted,[['beta','free_peer']]);
    assert.deepEqual((await pool.query('SELECT status,account FROM telegram_join_targets ORDER BY id')).rows,
      [{status:'already_member',account:'alpha'},{status:'pending',account:null},{status:'joined',account:'beta'}]);
    broken=false;
    now+=61000;
    for (const session of sessions) members.connected(session);
    await flush();
    assert.equal(members.isReadyForAssignment(sessions), true);
  } finally { await members.stop(); }
});

databaseTest('equal target counts prefer the lighter discussion workload', async pool => {
  const {online,service,submissions} = fixture(pool);
  online.set('alpha','11');
  online.set('beta','12');
  const store = createMembershipStore(pool);
  await store.replace('alpha','11',[{chatId:'-20',title:'Channel',username:'',kind:'channel'}]);
  await store.replace('beta','12',[{chatId:'-21',title:'Group',username:'',kind:'group'}]);
  const queue = service();
  await queue.add({reference:'@new_target'});
  await queue.processNext();
  assert.deepEqual(submissions,[['beta','new_target']]);
});

databaseTest('a newer full scan exposes missing coverage and parks detached replies until the same identity returns', async pool => {
  const { PostgresSources } = await import('../src/modules/monitoring/postgres.ts');
  const {online,service} = fixture(pool);
  online.set('alpha','11');
  const queue = service();
  const store = createMembershipStore(pool);
  const sources = new PostgresSources(pool);
  await pool.query("INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('alpha',11)");
  const before = await store.identify('alpha','11');
  await pool.query(`INSERT INTO telegram_join_targets(account,target_kind,target_value,chat_id,status,membership_observed_at)
    VALUES ('alpha','username','group_one',-11,'joined',clock_timestamp()),
           ('alpha','invite_hash','private_secret',-12,'already_member',clock_timestamp());
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,retry_at,last_reason)
    VALUES (11,-13,1,now()-interval '5 days','access')`);
  await store.replace('alpha','11',[],before);
  assert.equal((await queue.list()).targets.find(t=>t.chatId==='-11').status,'joined');
  await store.replace('alpha','11',[]);
  const missing = await queue.list({status:'membership_missing'});
  assert.equal(missing.targets.length,2);
  assert.equal((await queue.list({status:'joined'})).targets.length,0);
  assert.equal(await queue.processNext(),false);
  const rows = await sources.list('',0);
  assert.deepEqual(rows.map(r=>[r.chatId,r.accessStatus,r.dueReplies]),[
    ['-13','detached',0],['-12','membership_missing',0],['-11','membership_missing',0]]);
  assert.ok(!JSON.stringify(rows).includes('private_secret'));
  assert.equal((await sources.deferred(rows[0],0)).items.length,1);
  const retry = missing.targets.find(t=>t.chatId==='-11');
  const reopened = await queue.retry({id:retry.id});
  assert.equal(reopened.status,'pending');
  assert.equal(reopened.chatId,'-11', 'a moved public name must not change the peer selected for a retry');
  await store.replace('alpha','11',[-12,-13].map(id=>({chatId:String(id),title:'Test',username:'',kind:'group'})));
  assert.equal((await queue.list({status:'membership_missing'})).targets.length,0);
  assert.equal((await sources.list('',0)).find(r=>r.chatId==='-13').dueReplies,1);
  await assert.rejects(queue.retry({id:missing.targets.find(t=>t.chatId==='-12').id}),{code:'FAILED_PRECONDITION'});
});

databaseTest('restoring a chat paces overdue access checks without a join target, preserving edits and future retries', async pool => {
  const store = createMembershipStore(pool);
  await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('alpha',11);
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason,edited)
    SELECT 11,-19,n,7,now()-interval '5 days','access',true FROM generate_series(1,31) n;
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason)
    VALUES (11,-19,32,2,now()+interval '1 day','access')`);
  const group = {chatId:'-19',title:'Returned',username:'',kind:'group'};
  await store.replace('alpha','11',[]);
  await store.replace('alpha','11',[group]);
  const read = async () => (await pool.query(`SELECT count(*)::int AS n, min(attempts) AS attempts, bool_and(edited) AS edited,
    retry_at, retry_at>now()+interval '20 hours' AS future FROM telegram_deferred_replies GROUP BY retry_at ORDER BY retry_at`)).rows;
  const batch = await read();
  assert.deepEqual(batch.map(r=>r.n),[12,12,7,1]);
  assert.ok(batch.slice(0,3).every(r=>r.edited && r.attempts===7));
  assert.equal(batch[3].future,true);
  await store.replace('alpha','11',[group]);
  assert.deepEqual(await read(),batch);
});

databaseTest('a paced newcomer keeps its quota and a newly synced identity can join immediately',async pool=>{
  const {online,service,submissions}=fixture(pool,{joinAttemptIntervalSeconds:4500});
  online.set('old','101');
  online.set('new','102');
  const queue=service();
  await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id,accepts_joins)
    VALUES ('old',101,true),('new',102,true);
    INSERT INTO telegram_join_targets(target_kind,target_value,account,chat_id,status)
    SELECT 'username','covered_'||i,'old',-2000-i,'joined' FROM generate_series(1,40) AS i;`);
  await queue.add({reference:'@first_new'});
  await queue.add({reference:'@second_new'});
  assert.equal(await queue.processNext(),true);
  assert.equal(await queue.processNext(),false);
  online.set('later','103');
  assert.equal(await queue.processNext(),true);
  assert.deepEqual(submissions,[['new','first_new'],['later','second_new']]);
});

databaseTest('overdue approvals alternate with older imports and do not consume a recovery permit', async pool => {
  let spare = 12;
  const { online, service, submissions } = fixture(pool, {
    joinAttemptIntervalSeconds: 4500,
    planning: {
      workload: () => ({ pressure: 'critical', warming: false, suspended: false, stalled: 0, fresh: 0, delay: 0,
        schedulerSparePercent: spare, queueMs: 16000, localQueueP90Ms: 1200 }),
      publish() {},
    },
  });
  online.set('applicant', '1');
  online.set('reader', '2');
  const queue = service();
  await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id,accepts_joins)
    VALUES ('applicant',1,false),('reader',2,true);
    INSERT INTO telegram_join_targets(target_kind,target_value,account,chat_id,status,next_join_at) VALUES
      ('username','older_import',NULL,NULL,'pending',now()-interval '1 day'),
      ('username','next_import',NULL,NULL,'pending',now()-interval '1 hour'),
      ('username','check_first','applicant',-41,'awaiting_approval',now()-interval '2 minutes'),
      ('username','check_second','applicant',-42,'awaiting_approval',now()-interval '1 minute')`);
  assert.equal(await queue.processNext(), true);
  assert.equal((await pool.query('SELECT count(*) FROM telegram_admission_clock')).rows[0].count, '0');
  assert.equal((await pool.query("SELECT next_join_at > now() AS checked FROM telegram_join_targets WHERE chat_id=-41")).rows[0].checked, true);
  assert.equal(await queue.processNext(), true);
  assert.deepEqual(submissions, [['reader', 'older_import']]);
  assert.equal((await pool.query('SELECT count(*) FROM telegram_admission_clock')).rows[0].count, '1');
  spare = 1;
  assert.equal(await queue.processNext(), true);
  assert.equal(await queue.processNext(), false);
  assert.deepEqual(submissions, [['reader', 'older_import']]);
  assert.equal((await pool.query(`SELECT count(*) FROM telegram_join_targets
    WHERE status='awaiting_approval' AND account='applicant' AND next_join_at>now()`)).rows[0].count, '2');
});

databaseTest('039 deadline risk leaves new targets due, checks approvals, and resumes when there is room', async pool => {
  const { reserveNextTarget } = await import('../src/modules/targets/infrastructure/postgres/join-queue.ts');
  const sessions = [{ accountName: 'reader', userId: '1' }];
  await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id,accepts_joins) VALUES ('reader',1,true);
    INSERT INTO telegram_join_targets(target_kind,target_value,account,chat_id,status,next_join_at) VALUES
    ('username','unassigned',NULL,NULL,'pending',now()-interval '1 day'),
    ('username','approval','reader',-41,'awaiting_approval',now()-interval '1 minute')`);
  let atRisk = 1, capacity = 11, allocation;
  const reserve = () => reserveNextTarget(pool, () => sessions, () => true, undefined, {
    workload: () => ({ requests: 90, messages: 0, delay: 0, suspended: false, pressure: 'normal',
      monitoredChannels: 10, capacity, atRisk, sweepSeconds: 200, requestsPerFreshCheck: 2 }),
    publish: (name, user, plan) => { allocation = plan; },
  });
  assert.equal((await reserve()).readOnly, true);
  assert.equal(allocation.reason, 'deadline_risk');
  atRisk = 0;
  assert.equal(await reserve(), null); // The application still consumes the last slot.
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM telegram_join_targets
    WHERE status='pending' AND account IS NULL AND next_join_at<now()`)).rows[0].n, 1);
  capacity = 12;
  assert.equal((await reserve()).accountName, 'reader');
  assert.deepEqual([allocation.reason, allocation.planned], ['', 1]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM telegram_admission_clock')).rows[0].n, 0);
});

databaseTest('critical traffic reserves only one global lease and prefers a healthy light reader', async pool => {
  const { reserveNextTarget } = await import('../src/modules/targets/infrastructure/postgres/join-queue.ts');
  const sessions = ['old','light','warm'].map((accountName,i)=>({accountName,userId:String(i+1)}));
  await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id,accepts_joins)
    VALUES ('old',1,true),('light',2,true),('warm',3,true);
    INSERT INTO telegram_join_targets(target_kind,target_value,account,chat_id,status)
    SELECT 'username','previous_'||i,'old',-2000-i,'joined' FROM generate_series(1,90) AS i;
    INSERT INTO telegram_join_targets(target_kind,target_value)
    SELECT 'username','new_'||i FROM generate_series(1,318) AS i`);
  const published=new Map();
  const pick=()=>reserveNextTarget(pool,()=>sessions,()=>true,undefined,{
    workload:name=>({pressure:'critical',warming:name==='warm',queueMs:1500,fresh:0,delay:1,stalled:0,suspended:false}),
    publish:(name,_,plan)=>published.set(name,plan),
  });
  assert.equal((await pick()).accountName,'light');
  assert.equal(published.get('light').planned,1);
  assert.equal(await pick(),null);
  assert.ok(published.get('light').nextSeconds>880);
  await pool.query("UPDATE telegram_admission_clock SET reserved_at=now()-interval '16 minutes'");
  await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id,accepts_joins) VALUES ('offline',4,true);
    INSERT INTO telegram_join_targets(target_kind,target_value,account,status,next_join_at)
    VALUES ('username','transferable','offline','assigned',now()-interval '1 hour')`);
  const transfer=await pick();
  assert.equal(transfer.accountName,'light');
  assert.equal(transfer.previousAccount,'offline');
  assert.equal(await pick(),null);
  assert.equal((await pool.query("SELECT count(*) FROM telegram_join_targets WHERE account='old'")).rows[0].count,'90');
});
