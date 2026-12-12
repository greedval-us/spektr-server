import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Api, TelegramClient } from 'teleproto';
import { createPool } from '../src/db/index.js';
import { createSessionKeyLocks } from '../src/modules/sessions/infrastructure/postgres/session-key-locks.js';
import { createTelegramMonitor } from '../src/telegram/client.js';

const options = { apiId: 10, apiHash: 'x'.repeat(32), onMessage() {} };
const account = { name: 'work', session: '1' + Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]),
  Buffer.alloc(256, 7)]).toString('base64') };

test('a Telegram session must acquire exclusive ownership before connecting and close before unlocking', async t => {
  const calls = [];
  let available = false;
  const monitor = createTelegramMonitor({ ...options, acquireKey: async () => {
    calls.push('lock');
    return available ? async () => { calls.push('unlock'); } : null;
  } });
  t.after(() => monitor.stop());
  t.mock.method(TelegramClient.prototype, 'connect', async () => { calls.push('connect'); });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 41n }));
  t.mock.method(TelegramClient.prototype, 'destroy', async () => { calls.push('destroy'); });
  await assert.rejects(monitor.connect(account), { code: 'ABORTED' });
  assert.equal(calls.includes('connect'), false);
  calls.length = 0;
  available = true;
  await monitor.connect(account);
  await monitor.stop();
  assert.deepEqual(calls, ['lock', 'connect', 'destroy', 'unlock']);
});

test('separate servers with one database cannot claim the same MTProto key, even with multiple local sessions', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
}, async () => {
  const pool = createPool(process.env.TEST_DATABASE_URL);
  const first = createSessionKeyLocks(pool);
  const second = createSessionKeyLocks(pool);
  const key = () => randomBytes(32).toString('hex');
  const firstKey = key();
  const cleanups = [];
  const lost = () => assert.fail('healthy database connection reported a loss');
  try {
    const [a, b] = await Promise.all([first(firstKey, lost), first(key(), lost)]);
    cleanups.push(a, b);
    assert.equal(pool.totalCount, 1);
    assert.equal(await second(firstKey, lost), null);
    await a();
    const replacement = await second(firstKey, lost);
    assert.equal(typeof replacement, 'function');
    cleanups.push(replacement);
  } finally {
    for (const release of cleanups) await release();
    await pool.end();
  }
});

test('losing the PostgreSQL lock connection closes the Telegram transport and allows a fresh claim', async t => {
  const clients = [];
  const destroyed = Promise.withResolvers();
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 41n }));
  t.mock.method(TelegramClient.prototype, 'destroy', async () => { destroyed.resolve(); });
  const acquireKey = createSessionKeyLocks({ connect: async () => {
    const db = Object.assign(new EventEmitter(), { query: async () => ({ rows: [{ locked: true }] }), release() {} });
    clients.push(db);
    return db;
  } });
  const monitor = createTelegramMonitor({ ...options, acquireKey });
  t.after(() => monitor.stop());
  await monitor.connect(account);
  clients[0].emit('error', new Error('Connection lost'));
  await destroyed.promise;
  assert.deepEqual(monitor.connectedSessions(), []);
  await monitor.connect(account);
  assert.equal(clients.length, 2);
});

test('losing the account lock during identity verification cancels activation without invalidating the session', async t => {
  const identifying = Promise.withResolvers();
  const identity = Promise.withResolvers();
  let loseLock;
  const monitor = createTelegramMonitor({ ...options, acquireKey: async (_key, lost) => {
    loseLock = lost;
    return async () => {};
  } });
  t.after(() => monitor.stop());
  t.mock.method(TelegramClient.prototype, 'connect', async () => {});
  t.mock.method(TelegramClient.prototype, 'getMe', () => {
    identifying.resolve();
    return identity.promise;
  });
  t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  const pending = monitor.connect(account);
  await identifying.promise;
  loseLock();
  identity.resolve(new Api.User({ id: 41n }));
  await assert.rejects(pending, { code: 'UNAVAILABLE' });
  assert.deepEqual(monitor.connectedSessions(), []);
});
