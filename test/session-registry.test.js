import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionRegistry } from '../src/modules/sessions/infrastructure/session-registry.ts';

function fixture() {
  const registry = createSessionRegistry();
  const events = [];
  const create = () => ({ connected: true, updates: {}, destroy() { events.push('destroy'); } });
  const activate = async entry => {
    registry.claimIdentity(entry, '17');
    entry.keyLock = Promise.resolve(() => { events.push('release'); });
    return { accountName: entry.name, userId: entry.userId };
  };
  return { registry, events, create, activate };
}

test('a previous activation does not report success while the transport is offline', async t => {
  const { registry, events, create, activate } = fixture();
  t.after(() => registry.stop(async () => {}));
  const client = create();
  const identity = await registry.open('reader', 'key', () => client, activate);
  const reopen = () => registry.open('reader', 'key', assert.fail, assert.fail);
  for (const state of [false, undefined]) {
    client.connected = state;
    await assert.rejects(reopen(), { code: 'UNAVAILABLE' });
    assert.deepEqual(registry.connectedSessions(), []);
  }
  // Teleproto can restore the same transport without replacing its key lock.
  client.connected = true;
  assert.deepEqual(await reopen(), identity);
  assert.deepEqual(registry.connectedSessions(), [identity]);
  assert.deepEqual(events, []);
});

test('reopening checks that the original entry is still active after awaiting its identity', async () => {
  const { registry, create, activate } = fixture();
  await registry.open('reader', 'key', create, activate);
  const reopening = registry.open('reader', 'key', assert.fail, assert.fail);
  const closing = registry.close(registry.get('reader'));
  await assert.rejects(reopening, { code: 'UNAVAILABLE' });
  await closing;
});

test('a synchronous reader failure cannot prevent transport destruction and key release', async () => {
  const { registry, events, create, activate } = fixture();
  await registry.open('reader', 'key', create, activate);
  const entry = registry.get('reader');
  const error = new Error('stop failed');
  entry.reader = { stop() { throw error; } };
  const closing = registry.close(entry);
  assert.equal(registry.close(entry), closing);
  assert.deepEqual(registry.connectedSessions(), []);
  await assert.rejects(closing, cause => cause === error);
  assert.deepEqual(events, ['destroy', 'release']);
  assert.equal(registry.get('reader'), undefined);
});

test('failed activation releases the name and key so a new connection can claim them', async () => {
  const { registry, events, create, activate } = fixture();
  const error = new Error('activation failed');
  await assert.rejects(registry.open('reader', 'key', create, async entry => {
    await activate(entry);
    throw error;
  }), cause => cause === error);
  assert.deepEqual(registry.connectedSessions(), []);
  assert.deepEqual(events, ['destroy', 'release']);
  await registry.open('reader', 'key', create, activate);
  assert.deepEqual(registry.connectedSessions(), [{ accountName: 'reader', userId: '17' }]);
  await registry.stop(async () => {});
});
