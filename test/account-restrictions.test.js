import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Api, TelegramClient } from 'teleproto';
import { RPCMessageToError } from 'teleproto/errors';
import { createTelegramMonitor } from '../src/telegram/client.js';
import { createRequestScheduler } from '../src/telegram/request-scheduler.js';
import { deniedReason, rememberRestriction, shouldRefreshRestrictions } from '../src/telegram/method-policy.ts';
import { createPool, migrate } from '../src/db/index.js';
import { createUnreadWaitStore } from '../src/modules/matches/infrastructure/postgres/unread-waits.js';
import { listSessionInfo, setSessionParticipation } from '../src/modules/sessions/infrastructure/postgres/participation.js';
import { reserveNextTarget } from '../src/modules/targets/infrastructure/postgres/join-queue.js';

test('join and cleanup restrictions track SDK method names and give a freeze priority', () => {
  const joins = [Api.channels.JoinChannel, Api.messages.ImportChatInvite];
  const cleanup = [Api.channels.LeaveChannel, Api.messages.DeleteChatUser, Api.messages.DeleteHistory];
  const history = Api.messages.GetHistory.className;
  const restrictions = new Map();
  rememberRestriction(restrictions, joins[0].className, 'PEER_FLOOD');
  for (const method of joins) assert.equal(deniedReason(restrictions, method.className), 'PEER_FLOOD');
  for (const method of cleanup) assert.equal(deniedReason(restrictions, method.className), undefined);
  rememberRestriction(restrictions, 'account', 'FROZEN_METHOD_INVALID');
  rememberRestriction(restrictions, 'account', 'PEER_FLOOD');
  for (const method of [...joins, ...cleanup]) {
    assert.equal(shouldRefreshRestrictions(method.className), true);
    assert.equal(deniedReason(restrictions, method.className), 'FROZEN_METHOD_INVALID');
  }
  assert.equal(shouldRefreshRestrictions(history), false);
  assert.equal(deniedReason(restrictions, history), undefined);
});

for (const [errorMessage, errorCode, expectedReason] of [
  ['FROZEN_METHOD_INVALID', 420, 'account_frozen'], ['PEER_FLOOD', 400, 'restricted'],
]) {
  test(`${errorMessage} pauses new joins across reconnect, while history stays readable`, async t => {
    const restrictions = [];
    const waits = {
      remaining: async () => 0,
      postpone() { assert.fail('Account restrictions must not create a timed wait'); },
      restrictions: async () => [...restrictions],
      async restrict(userId, method, reason) { restrictions.push({ method, reason }); },
    };
    const calls = [];
    let sdk;
    t.mock.method(TelegramClient.prototype, 'connect', async function () {
      Object.defineProperty(this, 'connected', { value: true });
      sdk = this;
    });
    t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n }));
    t.mock.method(TelegramClient.prototype, 'invoke', async request => {
      calls.push(request.className);
      if (request instanceof Api.channels.JoinChannel) throw RPCMessageToError({ errorCode, errorMessage }, request);
      return {};
    });
    const records = [];
    const monitorOptions = { apiId: 111, apiHash: 'x'.repeat(32), onMessage() {}, shouldRead: () => false,
      recordError: event => records.push(event),
      unreadWaits: waits, requestSchedule: { globalGapMs: 0, accountGapMs: 0 } };
    const data = Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 3)]);
    const session = '1' + data.toString('base64');
    const denied = { code: 'PERMISSION_DENIED', failureReason: expectedReason, retryable: false };
    for (const name of ['original', 'restored']) {
      const monitor = createTelegramMonitor(monitorOptions);
      try {
        await monitor.connect({ name, session });
        if (name === 'original') await assert.rejects(sdk.invoke(new Api.channels.JoinChannel({
          channel: new Api.InputChannel({ channelId: 3n, accessHash: 4n }),
        })), denied);
        await assert.rejects(sdk.invoke(new Api.messages.ImportChatInvite({ hash: 'private-example' })), denied);
        await sdk.invoke(new Api.messages.GetHistory({ peer: new Api.InputPeerSelf() }));
      } finally {
        await monitor.stop();
      }
    }
    assert.deepEqual(calls, ['channels.JoinChannel', 'messages.GetHistory', 'messages.GetHistory']);
    assert.equal(restrictions.length, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].accountName, 'original');
    assert.equal(records[0].retryAt, undefined);
  });
}

test('a generic flood records the locally enforced fallback deadline when persistence fails', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  t.mock.method(console, 'warn', () => {});
  const waits = { remaining: async () => 0, postpone: async () => { throw new Error('offline'); } };
  const record = t.mock.fn();
  const schedule = createRequestScheduler(waits, { globalGapMs: 0, accountGapMs: 0 })('77', new AbortController().signal, record);
  const error = Object.assign(new Error(), { code: 420 });
  const send = t.mock.fn(async () => { throw error; });
  const method = 'messages.GetHistory';
  await assert.rejects(schedule(send, undefined, method), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 60 });
  await assert.rejects(schedule(send, undefined, method), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 60 });
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(record.mock.calls.map(call => call.arguments), [[method, error, new Date(1_060_000).toISOString()]]);
});

test('a pending flood deadline survives reconnect and persists only the remaining wait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  t.mock.method(console, 'warn', () => {});
  const writes = [];
  const start = createRequestScheduler({
    remaining: async () => 0,
    async postpone(user, seconds) {
      writes.push([user, seconds]);
      if (writes.length <= 2) throw new Error('offline');
    },
  }, { globalGapMs: 0, accountGapMs: 0 });
  const run = id => start(id, new AbortController().signal);
  const send = t.mock.fn(async () => {});
  const method = 'messages.GetHistory';
  await assert.rejects(run('1')(async () => { throw { errorMessage: 'FLOOD_WAIT_60' }; }, undefined, method),
    { code: 'RESOURCE_EXHAUSTED' });
  await run('2')(send, undefined, method);
  t.mock.timers.tick(12_000);
  const restored = run('1');
  await assert.rejects(restored(send, undefined, method), { retryAfterSeconds: 48 });
  t.mock.timers.tick(5_000);
  await assert.rejects(restored(send, undefined, method), { retryAfterSeconds: 43 });
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(writes, [['1', 60], ['1', 48], ['1', 43]]);
  t.mock.timers.tick(43_000);
  await restored(send, undefined, method);
  assert.equal(send.mock.callCount(), 2);
});

test('another active session observes persisted write restrictions, and a failed persistence is retried', async () => {
  let persisted = [], attempts = 0, sends = 0;
  const waits = {
    remaining: async () => 0,
    restrictions: async () => persisted,
    async restrict(id, method, reason) {
      if (++attempts === 1) throw new Error('offline');
      persisted = [{ method, reason }];
    },
  };
  const start = () => createRequestScheduler(waits, { globalGapMs: 0, accountGapMs: 0 })('77', new AbortController().signal);
  const first = start(), second = start();
  const send = async () => { sends++; };
  const denied = { code: 'PERMISSION_DENIED', retryable: false };
  await second(send, undefined, 'messages.GetDialogs');
  const rejectedJoin = async () => { throw Object.assign(new Error(), { errorMessage: 'PEER_FLOOD' }); };
  await assert.rejects(first(rejectedJoin, undefined, 'channels.JoinChannel'), denied);
  await assert.rejects(first(send, undefined, 'messages.ImportChatInvite'), denied);
  assert.equal(attempts, 2);
  await assert.rejects(second(send, undefined, 'channels.JoinChannel'), denied);
  assert.equal(sends, 1);
});

test('a pending freeze survives reconnect without blocking unrelated accounts or other peers', async t => {
  t.mock.method(console, 'warn', () => {});
  let offline = true;
  const saved = [];
  const waits = {
    remaining: async () => 0,
    async restrict(userId, method, reason) {
      if (offline) throw new Error('offline');
      saved.push([userId, method, reason]);
    },
  };
  const forAccount = createRequestScheduler(waits, { globalGapMs: 0, accountGapMs: 0 });
  const connect = id => forAccount(id, new AbortController().signal);
  const denied = { code: 'PERMISSION_DENIED', failureReason: 'account_frozen' };
  const read = 'messages.GetHistory';
  const leave = 'channels.LeaveChannel';
  const frozen = () => { throw Object.assign(new Error(), { errorMessage: 'FROZEN_PARTICIPANT_MISSING' }); };
  await assert.rejects(connect('77')(frozen, undefined, read), denied);
  const reconnected = connect('77');
  await assert.rejects(reconnected(assert.fail, undefined, leave), denied);
  assert.equal(await connect('78')(() => 'left', undefined, leave), 'left');
  offline = false;
  assert.equal(await reconnected(() => 'history', undefined, read), 'history');
  assert.deepEqual(saved, [['77', 'account', 'FROZEN_METHOD_INVALID']]);
  await assert.rejects(reconnected(assert.fail, undefined, 'channels.JoinChannel'), denied);
});

test('persisted restrictions follow Telegram identity and keep it out of new join assignments', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
}, async () => {
  const schema = 'spektr_restrictions_' + randomUUID().replaceAll('-', '');
  const admin = createPool(process.env.TEST_DATABASE_URL);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  const online = [{ accountName: 'renamed', userId: '77' }];
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(pool);
    const waits = createUnreadWaitStore(pool);
    await waits.restrict('77', 'messages.ImportChatInvite', 'PEER_FLOOD');
    await waits.restrict('77', 'messages.ImportChatInvite', 'FROZEN_METHOD_INVALID');
    await waits.restrict('77', 'messages.ImportChatInvite', 'PEER_FLOOD');
    assert.deepEqual(await waits.restrictions('77'), [{ method: 'messages.ImportChatInvite', reason: 'FROZEN_METHOD_INVALID' }]);
    assert.equal((await listSessionInfo(pool, ['renamed'], online))[0].acceptsJoins, false);
    await assert.rejects(setSessionParticipation(pool, { connectedSessions: () => online },
      { accountName: 'renamed', expectedUserId: '77', enabled: true }), { participationReason: 'telegram_restricted' });
    await pool.query(`INSERT INTO telegram_join_targets(target_kind, target_value) VALUES ('username', 'example')`);
    assert.equal(await reserveNextTarget(pool, () => online, () => true), null);
    assert.deepEqual(await waits.restrictions('78'), []);
  } finally {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});

test('cancellation frees a waiting slot before the active account RPC completes', async () => {
  const schedule = createRequestScheduler({ remaining: async () => 0 },
    { globalGapMs: 0, accountGapMs: 0, maxQueued: 1 })('1', new AbortController().signal);
  const gate = Promise.withResolvers();
  const running = schedule(() => gate.promise, undefined, 'messages.GetHistory');
  const cancel = new AbortController();
  const cancelled = assert.rejects(schedule(assert.fail, cancel.signal, 'messages.GetHistory'), { name: 'AbortError' });
  cancel.abort();
  const next = schedule(async () => 'ok', undefined, 'messages.GetHistory');
  gate.resolve();
  await Promise.all([running, cancelled, assert.doesNotReject(next)]);
  assert.equal(await next, 'ok');
});

test('busy accounts reserve a probe slot without interrupting active work or reordering normal calls', async () => {
  const schedule = createRequestScheduler({ remaining: async () => 0 },
    { globalGapMs: 0, accountGapMs: 0, maxQueued: 2 })('77', new AbortController().signal);
  const gate = Promise.withResolvers();
  const calls = [];
  const first = schedule(async () => { await gate.promise; calls.push('first'); }, undefined, 'messages.GetHistory');
  const submit = name => schedule(async () => calls.push(name), undefined, name);
  const pending = [first, submit('a'), submit('b')];
  await assert.rejects(submit('overflow'), { code: 'UNAVAILABLE' });
  pending.push(submit('updates.GetState'));
  gate.resolve();
  await Promise.all(pending);
  assert.deepEqual(calls, ['first', 'updates.GetState', 'a', 'b']);
});
