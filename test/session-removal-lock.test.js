import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Api, TelegramClient } from 'teleproto';
import { removingSessionSuffix } from '../src/config/index.js';
import { createSessionService } from '../src/modules/sessions/index.ts';
import { sessionFiles } from '../src/modules/sessions/infrastructure/files.js';
import { createTelegramMonitor } from '../src/telegram/client.js';

function serializedKey(byte) {
  return '1' + Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, byte)]).toString('base64');
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-shared-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = new Set();
  const connect = t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n }));
  const acquire = async key => {
    if (keys.has(key)) return null;
    keys.add(key);
    return async () => { keys.delete(key); };
  };
  const file = join(directory, 'work.session');
  await writeFile(file, serializedKey(1));
  function server(acquireKey = acquire) {
    const auth = { apiId: 11, apiHash: 'x'.repeat(32) };
    const monitor = createTelegramMonitor({ ...auth, acquireKey, onMessage() {} });
    t.after(() => monitor.stop());
    const removeData = t.mock.fn(async () => ({}));
    const service = createSessionService({ ...auth, directory, connect: monitor.connect, prepareRemoval: monitor.releaseInactive,
      withRemovalLock: monitor.withRemovalLock, removeData });
    return { ...service, stop: monitor.stop, removeData };
  }
  const selected = async () => ({ accountName: 'work', expectedRevision: (await sessionFiles(directory, 'work').snapshot()).revision });
  return { file, marker: join(directory, 'work' + removingSessionSuffix), server, acquire, keys, connect, selected };
}

test('another server cannot remove or recover deletion while the original Telegram key is active', async t => {
  const { file, marker, server, keys, selected } = await fixture(t);
  const first = server(), second = server();
  const request = await selected();
  await first.connect(request);
  await assert.rejects(second.remove(request), { code: 'ABORTED' });
  assert.equal(await readFile(file, 'utf8'), serializedKey(1));
  await rename(file, marker);
  await second.recoverRemovals();
  assert.equal(second.removeData.mock.callCount(), 0);
  assert.equal(await readFile(marker, 'utf8'), serializedKey(1));
  await first.stop();
  await second.recoverRemovals();
  assert.equal(second.removeData.mock.callCount(), 1);
  assert.equal(keys.size, 0);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await writeFile(file, 'damaged key');
  await assert.rejects(second.remove(request), { code: 'ABORTED' });
  await second.remove(await selected());
  assert.equal(second.removeData.mock.callCount(), 2);
  assert.equal(keys.size, 0);
});

test('a pending restore rechecks the saved key under its lock before opening Telegram', async t => {
  const { file, server, acquire, connect, keys, selected } = await fixture(t);
  const waiting = Promise.withResolvers(), proceed = Promise.withResolvers();
  const first = server(async key => { waiting.resolve(); await proceed.promise; return acquire(key); });
  const second = server();
  const request = await selected();
  const started = first.connect(request);
  await waiting.promise;
  try {
    await second.remove(request);
    await writeFile(file, serializedKey(2));
  } finally { proceed.resolve(); }
  await assert.rejects(started, { code: 'ABORTED' });
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(keys.size, 0);
  await second.connect(request);
  assert.equal(connect.mock.callCount(), 1);
});
