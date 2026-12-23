import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createMembershipService } from '../src/modules/sessions/memberships.js';
import { MembershipSync } from '../src/modules/sessions/application/membership-sync.ts';
import { createTargetService } from '../src/modules/targets/index.ts';

function fixture() {
  const accountName = 'reader';
  const state = { userId: '51', time: Date.now(), reads: 0, page: null, discard: false, wakes: 0, readerWakes: 0 };
  const monitor = {
    connectedSessions: () => state.userId ? [{ accountName, userId: state.userId }] : [],
    targetAccount: () => ({
      wakeReader() { state.readerWakes++; },
      listMemberships(requested) {
        state.requested = requested;
        state.reads++;
        return state.dialogs.promise;
      },
    }),
  };
  const store = {
    async identify(name, userId) {
      if (state.page?.userId !== userId) state.page = null;
    },
    async list({ userId }) {
      const page = state.page && (!userId || state.page.userId === userId) ? state.page : null;
      return { syncedAt: page?.syncedAt ?? '', memberships: page?.memberships ?? [], nextBeforeId: '' };
    },
    async replace(name, userId, memberships) {
      if (state.discard) return false;
      state.page = { userId, memberships, syncedAt: new Date(state.time).toISOString() };
      return true;
    },
  };
  state.dialogs = Promise.withResolvers();
  const service = createMembershipService({ monitor, store, now: () => state.time, onSynchronized() { state.wakes++; } });
  return { state, service, monitor, list: (refresh = false) => service.list({ accountName, refresh }),
    connect: () => service.connected({ accountName, userId: state.userId }) };
}

test('an explicit list refresh promotes the running scan without creating another one', async t => {
  const { state, connect, list, service } = fixture();
  t.after(() => { state.dialogs.resolve([]); return service.stop(); });
  connect();
  await setImmediate();
  assert.equal(state.requested(), false);
  await list();
  assert.equal(state.requested(), false);
  await list(true);
  assert.equal(state.requested(), true);
  assert.equal(state.reads, 1);
  state.dialogs.resolve([]);
  await setImmediate();
  assert.equal(state.requested(), false);
});

test('a membership scan never publishes dialogs from a different transport identity', async t => {
  const { state, service, monitor, connect } = fixture();
  t.after(() => service.stop());
  monitor.targetAccount = () => ({ userId: '52', listMemberships: async () => [{ chatId: '-13' }] });
  connect();
  await setImmediate();
  assert.equal(state.page, null);
  assert.equal(state.wakes, 0);
  assert.equal(service.isReadyForAssignment(monitor.connectedSessions()), false);
});

test('a single session discovers manual joins and departures with an empty queue and no UI', async t => {
  const { state, service, monitor, connect } = fixture();
  t.after(() => service.stop());
  const pool = { query: async () => ({ rows: [] }), connect: async () => ({
    on() {}, off() {}, release() {}, query: async () => ({ rows: [{ won: false }] }),
  }) };
  const targets = createTargetService({ pool, monitor, refreshSessionMemberships: service.connected });
  connect();
  state.dialogs.resolve([{ chatId: '-1' }]);
  await setImmediate();
  for (const groupIds of [['-2'], ['-2'], []]) {
    state.dialogs = Promise.withResolvers();
    state.time += 60_000;
    await targets.processNext();
    state.dialogs.resolve(groupIds.map(chatId => ({ chatId })));
    await setImmediate();
    assert.deepEqual(state.page.memberships.map(m => m.chatId), groupIds);
  }
  assert.equal(state.readerWakes, 1);
});

test('membership notifications coalesce, invalidate assignment and survive a scan already in progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, service, monitor, connect, list } = fixture();
  t.after(() => { state.dialogs.resolve([]); return service.stop(); });
  const online = monitor.connectedSessions();
  connect();
  await setImmediate();
  service.changed(online[0]);
  service.changed(online[0]);
  state.dialogs.resolve([]);
  await setImmediate();
  assert.equal(service.isReadyForAssignment(online), false);
  assert.equal((await list()).syncState, 'syncing');
  assert.equal(state.reads, 1);
  state.dialogs = Promise.withResolvers();
  state.time += 2_000;
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(state.reads, 2);
  state.dialogs.resolve([{ chatId: '-17' }]);
  await setImmediate();
  assert.equal((await list()).memberships[0].chatId, '-17');
  assert.equal(service.isReadyForAssignment(online), true);
  assert.equal(state.readerWakes, 1);
  service.changed({ ...online[0], userId: '99' });
  assert.equal(service.isReadyForAssignment(online), true);
  service.changed(online[0]);
  await service.forget('reader');
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(state.reads, 2);
});

test('notifications cannot bypass a Telegram wait and a failed scan keeps the previous groups', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, service, connect, list, monitor } = fixture();
  t.after(() => service.stop());
  connect();
  state.dialogs.resolve([{ chatId: '-1' }]);
  await setImmediate();
  state.dialogs = Promise.withResolvers();
  await list(true);
  state.dialogs.reject(Object.assign(new Error('wait'), { retryAfterSeconds: 120 }));
  await setImmediate();
  service.changed(monitor.connectedSessions()[0]);
  state.time += 90_000;
  t.mock.timers.tick(90_000);
  await setImmediate();
  assert.equal(state.reads, 2);
  assert.equal((await list()).memberships[0].chatId, '-1');
  state.dialogs = Promise.withResolvers();
  state.time += 30_000;
  connect();
  state.dialogs.resolve([{ chatId: '-2' }]);
  await setImmediate();
  assert.equal(state.readerWakes, 1);
});

test('connect and repeated reads share a scan, retain complete results during a flood wait and serve offline', async () => {
  const { state, service, list, connect } = fixture();
  connect();
  const pages = await Promise.all([list(), list(true), list()]);
  assert.ok(pages.every(page => page.syncState === 'syncing' && !page.syncedAt));
  assert.equal(state.reads, 1);
  state.dialogs.resolve([{ chatId: '-19', title: 'Before Spektr', kind: 'group', username: '' }]);
  await setImmediate();
  assert.equal((await list()).syncState, 'ready');
  state.dialogs = Promise.withResolvers();
  assert.equal((await list(true)).memberships[0].chatId, '-19');
  state.dialogs.reject(Object.assign(new Error('FLOOD_WAIT'), { retryAfterSeconds: 120 }));
  await setImmediate();
  state.time += 90_000;
  const stale = await list(true);
  assert.equal(stale.syncState, 'error');
  assert.equal(stale.memberships[0].title, 'Before Spektr');
  assert.equal(state.reads, 2);
  state.time += 30_001;
  state.dialogs = Promise.withResolvers();
  assert.equal((await list()).syncState, 'syncing');
  state.dialogs.resolve([]);
  await setImmediate();
  state.userId = '';
  assert.deepEqual(await list(), { syncState: 'offline', syncedAt: new Date(state.time).toISOString(), memberships: [], nextBeforeId: '' });
  await service.stop();
});

test('forget drains the old scan and the next login synchronizes immediately even with the same Telegram ID', async () => {
  const { state, service, connect } = fixture();
  connect();
  await setImmediate();
  state.userId = '';
  const forgotten = service.forget('reader');
  state.dialogs.resolve([{ chatId: '-17' }]);
  await forgotten;
  assert.equal(state.page, null);
  assert.equal(service.isReadyForAssignment([{ accountName: 'reader', userId: '51' }]), false);
  state.userId = '51';
  state.dialogs = Promise.withResolvers();
  connect();
  state.dialogs.resolve([{ chatId: '-18' }]);
  await setImmediate();
  assert.equal(state.page.memberships[0].chatId, '-18');
  await service.stop();
});

test('a new identity under the same session name never receives its predecessor’s in-flight snapshot', async () => {
  const { state, service, list, connect } = fixture();
  connect();
  await setImmediate();
  const previous = state.dialogs;
  state.userId = '52';
  state.dialogs = Promise.withResolvers();
  connect();
  previous.resolve([{ chatId: '-1', title: 'Old identity' }]);
  await setImmediate();
  assert.deepEqual((await list()).memberships, []);
  assert.equal(state.page, null);
  state.dialogs.resolve([{ chatId: '-2', title: 'Current identity' }]);
  await setImmediate();
  assert.equal((await list()).memberships[0].title, 'Current identity');
  await service.stop();
});

test('a new import requests a fresh scan even within the TTL and concurrent requests share that scan', async () => {
  const { state, service, connect } = fixture();
  const online = [{ accountName: 'reader', userId: state.userId }];
  connect();
  state.dialogs.resolve([]);
  await setImmediate();
  assert.equal(service.isReadyForAssignment(online), true);
  state.dialogs = Promise.withResolvers();
  assert.equal(service.isReadyForAssignment(online, true), false);
  assert.equal(service.isReadyForAssignment(online, true), false);
  assert.equal(service.isReadyForAssignment(online), false);
  await setImmediate();
  assert.equal(state.reads, 2);
  state.dialogs.reject(Object.assign(new Error('wait'), { retryAfterSeconds: 600 }));
  await setImmediate();
  assert.equal(service.isReadyForAssignment(online, true), false);
  await setImmediate();
  assert.equal(state.reads, 2);
  await service.stop();
});

test('a discarded scan blocks assignment and retries until a new scan is published, without a worker poll', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, service, connect, list } = fixture();
  t.after(() => service.stop());
  const online = [{ accountName: 'reader', userId: state.userId }];
  connect();
  state.dialogs.resolve([{ chatId: '-1' }]);
  await setImmediate();
  assert.equal(service.isReadyForAssignment(online), true);

  state.discard = true;
  state.dialogs = Promise.withResolvers();
  await list(true);
  state.dialogs.resolve([{ chatId: '-2' }]);
  await setImmediate();
  assert.equal(state.wakes, 1);
  assert.equal(service.isReadyForAssignment(online), false);
  const page = await list();
  assert.equal(page.syncState, 'syncing');
  assert.deepEqual(page.memberships, [{ chatId: '-1' }]);

  for (const publish of [false, true]) {
    state.discard = !publish;
    state.dialogs = Promise.withResolvers();
    const previousReads = state.reads;
    await setImmediate();
    assert.equal(state.reads, previousReads);
    state.time += 30_000;
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.equal(state.reads, previousReads + 1);
    state.dialogs.resolve([{ chatId: '-3' }]);
    await setImmediate();
    assert.equal(state.wakes, publish ? 2 : 1);
  }
  assert.equal(service.isReadyForAssignment(online), true);
  assert.deepEqual((await list()).memberships, [{ chatId: '-3' }]);
});

test('cleanup cannot bypass a flood wait when refreshing memberships', async () => {
  const { state, service, connect } = fixture();
  connect();
  await setImmediate();
  state.dialogs.reject(Object.assign(new Error('wait'), { retryAfterSeconds: 120 }));
  await setImmediate();
  state.dialogs = Promise.withResolvers();
  state.dialogs.resolve([]);
  assert.equal(await service.refreshAfterCleanup('reader', state.userId), false);
  assert.equal(state.reads, 1);
  state.time += 120_000;
  assert.equal(await service.refreshAfterCleanup('reader', state.userId), true);
  await service.stop();
});

test('a cancelled change timer cannot supersede the cleanup refresh or publish after stop', async () => {
  const gate = Promise.withResolvers();
  let timer;
  let reads = 0, published = 0, cancellations = 0;
  const sync = new MembershipSync({
    userId: '51', accountName: 'reader', isOnline: () => true, now: () => 0,
    monitor: { targetAccount: () => ({ userId: '51', listMemberships() { reads++; return gate.promise; } }) },
    store: { async identify() {}, async replace() { published++; return true; } },
    schedule(delay, run) { timer = run; return () => { cancellations++; }; },
  });
  sync.notify();
  const refresh = sync.refreshAfterCleanup();
  await setImmediate();
  assert.equal(cancellations, 1);
  timer();
  assert.equal(sync.ensureFresh(true), false);
  await setImmediate();
  assert.equal(reads, 1);
  const stopped = sync.stop();
  assert.equal(sync.stop(), stopped);
  gate.resolve([]);
  assert.equal(await refresh, false);
  await stopped;
  assert.equal(published, 0);
  assert.equal(sync.ensureFresh(), false);
});

test('stopped membership state never reports a fresh assignment after publishing', async () => {
  const sync = new MembershipSync({
    userId: '51', accountName: 'reader', isOnline: () => true, now: () => 0,
    monitor: { targetAccount: () => ({ userId: '51', listMemberships: async () => [] }) },
    store: { async identify() {}, async replace() { return true; } },
    schedule() { assert.fail('stopped sessions must not schedule timers'); },
  });
  assert.equal(sync.ensureFresh(), false);
  await setImmediate();
  assert.equal(sync.ensureFresh(), true);
  await sync.stop();
  assert.equal(sync.ensureFresh(), false);
  sync.notify();
});

test('assignment waits for every current identity and retries stale or failed snapshots only when due', async () => {
  const online = [{ accountName: 'first', userId: '51' }, { accountName: 'paused', userId: '52' }];
  const dialogs = new Map(online.map(({ accountName }) => [accountName, Promise.withResolvers()]));
  const reads = [];
  let time = 0;
  let wakes = 0;
  const monitor = {
    connectedSessions: () => online,
    targetAccount(name) {
      return { listMemberships() { reads.push(name); return dialogs.get(name).promise; } };
    },
  };
  const service = createMembershipService({
    monitor, store: { async identify() {}, async replace() { return true; } }, now: () => time,
    onSynchronized() { wakes++; },
  });
  const ready = () => service.isReadyForAssignment(online);
  assert.equal(ready(), false);
  assert.equal(ready(), false);
  await setImmediate();
  assert.deepEqual(reads, ['first', 'paused']);
  dialogs.get('first').resolve([]);
  await setImmediate();
  assert.equal(ready(), false);
  dialogs.get('paused').resolve([]);
  await setImmediate();
  assert.equal(ready(), true);
  assert.equal(wakes, 2);
  time += 60_000;
  for (const name of dialogs.keys()) dialogs.set(name, Promise.withResolvers());
  assert.equal(ready(), false);
  await setImmediate();
  dialogs.get('first').resolve([]);
  dialogs.get('paused').reject(Object.assign(new Error('wait'), { retryAfterSeconds: 120 }));
  await setImmediate();
  assert.equal(wakes, 3);
  assert.equal(ready(), false);
  assert.deepEqual(reads, ['first', 'paused', 'first', 'paused']);
  time += 120_000;
  for (const name of dialogs.keys()) dialogs.set(name, Promise.withResolvers());
  assert.equal(ready(), false);
  await setImmediate();
  for (const result of dialogs.values()) result.resolve([]);
  await setImmediate();
  assert.equal(ready(), true);
  online[1] = { accountName: 'paused', userId: '84' };
  dialogs.set('paused', Promise.withResolvers());
  assert.equal(ready(), false);
  await setImmediate();
  dialogs.get('paused').resolve([]);
  await setImmediate();
  assert.equal(ready(), true);
  assert.equal(reads.length, 7);
  await service.stop();
  assert.equal(ready(), false);
});

test('database errors never allow a worker to bypass full membership publication', async t => {
  const sessions = [{ accountName:'worker',userId:'1' }];
  let now=0;
  const service = createMembershipService({
    monitor:{ connectedSessions:()=>sessions,targetAccount:()=>({ userId:'1',listMemberships:async()=>[] }) },
    store:{ async identify() {}, async replace() { throw Object.assign(Error(),{code:'UNAVAILABLE'}); } },
    now:()=>now,
  });
  t.after(()=>service.stop());
  for (let i=0;i<2;i++) {
    service.connected(sessions[0]);
    await setImmediate();
    assert.equal(service.assignmentProbes(sessions), null);
    now+=31000;
  }
});
