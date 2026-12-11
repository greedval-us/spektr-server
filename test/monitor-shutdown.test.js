import assert from 'node:assert/strict';
import test from 'node:test';
import { TelegramClient } from 'teleproto';
import { createTelegramMonitor } from '../src/telegram/client.js';

test('stopping during key acquisition releases the late lock once and never opens the transport', async t => {
  const acquiring = Promise.withResolvers();
  const lock = Promise.withResolvers();
  const events = [];
  t.mock.method(TelegramClient.prototype, 'connect', async () => { events.push('connect'); });
  t.mock.method(TelegramClient.prototype, 'destroy', async () => { events.push('destroy'); });
  const monitor = createTelegramMonitor({
    apiId: 123, apiHash: 'x'.repeat(32), onMessage() {},
    acquireKey() { acquiring.resolve(); return lock.promise; },
  });
  const session = '1' + Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 1)]).toString('base64');
  const connecting = assert.rejects(monitor.connect({ name: 'reader', session }), { code: 'UNAVAILABLE' });
  await acquiring.promise;
  const stopping = monitor.stop();
  assert.equal(monitor.stop(), stopping);
  lock.resolve(async () => { events.push('unlock'); });
  await Promise.all([connecting, stopping]);
  assert.deepEqual(events, ['destroy', 'unlock']);
  assert.deepEqual(monitor.connectedSessions(), []);
});
