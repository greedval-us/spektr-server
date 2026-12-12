import { cleanupReply } from '../src/grpc/cleanup.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Api, Logger, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { sessionCleanup, telegramConfig } from '../src/config/telegram.js';
import { createCleanupService } from '../src/modules/sessions/application/cleanup.js';
import { createDialogCleanup } from '../src/modules/sessions/infrastructure/telegram/cleanup.js';
import { createRequestScheduler } from '../src/telegram/request-scheduler.js';
import { ScheduledTelegramClient } from '../src/telegram/scheduled-client.js';

for (const [kind, peer] of [
  ['private', new Api.InputPeerSelf()],
  ['group', new Api.InputPeerChat({ chatId: 8n })],
  ['channel', new Api.InputPeerChannel({ channelId: 9n, accessHash: 5n })],
]) {
  test(`a lost cleanup lock cancels a queued ${kind} operation before dispatch`, async t => {
    const client = new ScheduledTelegramClient(new StringSession(''), 123, 'x'.repeat(32),
      { baseLogger: new Logger('none') });
    const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => ({ offset: 0 }));
    const scheduler = createRequestScheduler({ remaining: async () => 0 }, { globalGapMs: 0, accountGapMs: 0 });
    const schedule = scheduler('17', new AbortController().signal);
    const release = Promise.withResolvers();
    const queued = Promise.withResolvers();
    const preceding = schedule(() => release.promise, undefined, 'messages.GetDialogs');
    client.scheduleRequest = (...args) => {
      queued.resolve();
      return schedule(...args);
    };
    let lost = false;
    const check = () => { if (lost) throw Object.assign(new Error(), { code: 'UNAVAILABLE' }); };
    const cleanup = createDialogCleanup(client, () => {});
    const work = cleanup.remove({ kind, inputEntity: peer }, 30, check);
    await Promise.race([queued.promise, work.then(() => assert.fail('operation was never queued'))]);
    lost = true;
    release.resolve();
    await preceding;
    await assert.rejects(work, { code: 'UNAVAILABLE' });
    assert.equal(send.mock.callCount(), 0);
  });
}

test('normal and archived conversations, including Saved Messages, use self-only removal operations', async () => {
  const requests = [];
  const dialogs = [
    { id: '4', entity: new Api.User({ id: 4n, self: true }), inputEntity: new Api.InputPeerSelf() },
    { id: '-8', entity: new Api.Chat({ id: 8n }), inputEntity: new Api.InputPeerChat({ chatId: 8n }) },
    { id: '-1000000000008', entity: new Api.Channel({ id: 8n }), inputEntity: new Api.InputPeerChannel({ channelId: 8n, accessHash: 5n }) },
    { id: '-1000000000009', entity: new Api.Channel({ id: 9n, creator: true, megagroup: true }) },
  ];
  const api = createDialogCleanup({
    async *iterDialogs(options) {
      assert.equal(options.folder, undefined);
      for (const dialog of dialogs) yield { ...dialog, dialog: { topMessage: 72 } };
    },
    async invoke(request) {
      requests.push(request);
      return { offset: requests.length === 1 ? 1 : 0 };
    },
  }, () => {});
  const rows = await api.list();
  assert.deepEqual(rows.map(d => d.kind), ['private','group','channel','supergroup']);
  for (const row of rows) await api.remove(row, 60);
  assert.deepEqual(requests.map(r => r.className), [
    'messages.DeleteHistory','messages.DeleteHistory','messages.DeleteChatUser','messages.DeleteHistory','channels.LeaveChannel',
  ]);
  for (const r of requests.filter(r => r instanceof Api.messages.DeleteHistory)) {
    assert.equal(r.maxId, 60);
    assert.equal(r.revoke, false);
  }
  assert(requests[2].userId instanceof Api.InputUserSelf);
  assert.equal(requests[2].revokeHistory, false);
  assert.equal(requests[4].channel.channelId, 8n);
});

function setup() {
  const source = new Map([
    ['1', { peerId: '1', kind: 'private', topId: 7 }],
    ['-2', { peerId: '-2', kind: 'group', owned: true, topId: 9 }],
  ]);
  let data;
  let userId = '13';
  let clock = 0;
  let leases = 0;
  let refreshed = 0;
  const finished = Promise.withResolvers();
  const records = [];
  const cleanup = {
    list: async () => [...source.values()],
    async remove(d, maxId) { assert.equal(maxId, 7); source.delete(d.peerId); return 'removed'; },
  };
  const store = {
    async status(accountName, id) {
      return data?.accountName === accountName && (!id || id === data.jobId) ? { ...data } : { status: 'idle' };
    },
    async begin(accountName, id, jobId) {
      assert.equal(id, userId);
      leases++;
      data = { accountName, jobId, status: 'running' };
      return {
        check() {},
        async record(peerId, result) { records.push([peerId, result]); },
        async finish(result) { Object.assign(data, result, { status: result.incomplete || result.live?.length ? 'partial' : 'succeeded' }); },
        async release() { finished.resolve(); },
      };
    },
  };
  const service = createCleanupService({ store, monitor: { targetAccount: () => ({ userId, cleanup }) },
    refreshMemberships: async () => { refreshed++; return true; }, now: () => clock });
  return { service, source, finished: finished.promise, records, leases: () => leases, refreshed: () => refreshed,
    cleanup, changeUser: () => { userId = '14'; }, expire: () => { clock += sessionCleanup.previewTtlMs; } };
}

test('confirmation is bound to the previewed account, membership snapshot and expiry; repeats share one job', async () => {
  const t = setup();
  const plan = await t.service.preview({ accountName: 'work', expectedUserId: '13' });
  assert.equal(plan.total, 2);
  assert.equal(plan.owned, 1);
  await assert.rejects(t.service.start({ ...plan, accountName: 'other' }), { code: 'FAILED_PRECONDITION' });
  assert.equal(t.leases(), 0);
  t.source.get('1').title = 'renamed';
  t.source.set('3', { peerId: '3', kind: 'private', topId: 56 });
  await Promise.all([t.service.start(plan), t.service.start(plan)]);
  await t.finished;
  await nextTurn();
  const result = await t.service.start(plan);
  assert.equal(result.status, 'partial');
  assert.equal(result.jobId, plan.previewId);
  assert.equal(t.leases(), 1);
  assert.deepEqual(t.records, [['1','removed'], ['-2','blocked']]);
  assert.deepEqual(result.live.map(d => d.peerId), ['-2','3']);
  assert.equal(t.refreshed(), 1);
  const expired = await t.service.preview({ accountName: 'work', expectedUserId: '13' });
  t.expire();
  await assert.rejects(t.service.start(expired), { code: 'FAILED_PRECONDITION' });
  const next = await t.service.preview({ accountName: 'work', expectedUserId: '13' });
  t.changeUser();
  await assert.rejects(t.service.start(next), { code: 'FAILED_PRECONDITION' });
});

test('Telegram flood wait stops immediately and reports the remaining wait instead of a clean result', async () => {
  const t = setup();
  const plan = await t.service.preview({ accountName: 'work', expectedUserId: '13' });
  t.cleanup.remove = async () => { throw Object.assign(new Error('private RPC data'), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 88 }); };
  await t.service.start(plan);
  await t.finished;
  await nextTurn();
  const result = await t.service.status({ accountName: 'work', jobId: plan.previewId });
  assert.equal(result.status, 'partial');
  assert.equal(result.retryAfterSeconds, 88);
  assert.equal(result.live, null);
  assert.equal(result.reason, 'rate_limited');
  const reply = cleanupReply(result);
  assert.equal(reply.reasonCode, 'rate_limited');
  assert.match(reply.reason, /Telegram/);
  assert.doesNotMatch(reply.reason, /private/);
  const legacy = { reason: 'Обновите список групп.' };
  assert.deepEqual(cleanupReply(legacy), legacy);
  assert.deepEqual(t.records, []);
  await assert.rejects(t.service.preview({ accountName: 'work', expectedUserId: '13' }), { code: 'RESOURCE_EXHAUSTED' });
});

test('cleanup uses the shared Telegram delay when the server omits the wait duration', async () => {
  const t = setup();
  const plan = await t.service.preview({ accountName: 'work', expectedUserId: '13' });
  t.cleanup.remove = async () => { throw Object.assign(new Error(), { code: 'RESOURCE_EXHAUSTED' }); };
  await t.service.start(plan);
  await t.finished;
  const result = await t.service.status({ accountName: 'work', jobId: plan.previewId });
  assert.equal(result.retryAfterSeconds, telegramConfig.defaultFloodWaitSeconds);
});

test('cleanup skips changed dialog types and records a permanent failure without stopping the next item', async () => {
  const t = setup();
  t.source.set('3', { peerId: '3', kind: 'private', topId: 8 });
  t.source.set('4', { peerId: '4', kind: 'private', topId: 9 });
  const plan = await t.service.preview({ accountName: 'work', expectedUserId: '13' });
  t.source.set('3', { peerId: '3', kind: 'group', topId: 8 });
  t.source.delete('4');
  const attempted = [];
  t.cleanup.remove = async dialog => {
    attempted.push(dialog.peerId);
    throw Object.assign(new Error('internal detail'), { code: 'PERMISSION_DENIED' });
  };
  await t.service.start(plan);
  await t.finished;
  assert.deepEqual(attempted, ['1']);
  assert.deepEqual(t.records, [['1', 'failed'], ['-2', 'blocked'], ['3', 'blocked'], ['4', 'removed']]);
  assert.equal((await t.service.status(plan)).status, 'partial');
});

test('queued cleanups use the same recovery and preview guard as running cleanups', async () => {
  let checks = 0;
  const cleanup = createCleanupService({
    monitor: { targetAccount: () => ({ userId: '1' }) },
    store: {
      status: async () => ({ status: 'queued' }),
      recover: async account => { assert.equal(account, 'work'); checks++; },
    },
  });
  await assert.rejects(cleanup.preview({ accountName: 'work', expectedUserId: '1' }), { code: 'ALREADY_EXISTS' });
  assert.equal(checks, 1);
});

test('cleanup rejects a reused name before reading dialogs, including while a preview is pending', async () => {
  const t = setup();
  const selected = { accountName: 'work', expectedUserId: '13' };
  const pending = t.service.preview(selected);
  await assert.rejects(t.service.preview({ ...selected, expectedUserId: '11' }), { code: 'ABORTED' });
  assert.equal((await pending).userId, '13');
  t.changeUser();
  t.cleanup.list = assert.fail;
  await assert.rejects(t.service.preview(selected), { code: 'ABORTED' });
  await assert.rejects(t.service.preview({ accountName: 'work' }), { code: 'INVALID_ARGUMENT' });
  assert.equal(t.leases(), 0);
});

test('cleanup status rejects replacement accounts even when the session changes while reading', async () => {
  const t = setup();
  const request = { accountName: 'work', expectedUserId: '13' };
  assert.equal((await t.service.status(request)).status, 'idle');
  const pending = t.service.status(request);
  t.changeUser();
  await assert.rejects(pending, { code: 'ABORTED' });
  await assert.rejects(t.service.status(request), { code: 'ABORTED' });
  await assert.rejects(t.service.status({ ...request, expectedUserId: '' }), { code: 'INVALID_ARGUMENT' });
  assert.equal((await t.service.status({ accountName: 'work' })).status, 'idle');
});
