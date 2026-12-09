import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createMembershipService } from '../src/session-memberships.js';

function fixture() {
  const accountName = 'reader';
  const state = { userId: '51', time: Date.now(), reads: 0, page: null };
  const monitor = {
    connectedSessions: () => state.userId ? [{ accountName, userId: state.userId }] : [],
    targetAccount: () => ({
      listMemberships() {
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
      state.page = { userId, memberships, syncedAt: new Date(state.time).toISOString() };
    },
  };
  state.dialogs = Promise.withResolvers();
  const service = createMembershipService({ monitor, store, now: () => state.time });
  return { state, service, list: (refresh = false) => service.list({ accountName, refresh }),
    connect: () => service.connected({ accountName, userId: state.userId }) };
}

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
    monitor, store: { async identify() {}, async replace() {} }, now: () => time,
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
