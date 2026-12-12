import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGuardedLogin } from '../src/modules/sessions/infrastructure/telegram/login-guard.js';
import { LoginWaitStore } from '../src/modules/sessions/infrastructure/telegram/login-waits.js';

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-waits-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const phoneNumber = '+15550100123';
const key = Buffer.alloc(32, 3);

test('a shorter fallback cannot replace a longer deadline, including after a restart', async t => {
  const directory = await temporaryDirectory(t);
  await writeFile(join(directory, '.telegram-login.key'), 'a'.repeat(43));
  const first = new LoginWaitStore(null, directory);
  const phoneKey = await first.keyFor(phoneNumber);
  const deadline = Date.parse(await first.keepWait(phoneKey, 300));
  const restarted = new LoginWaitStore(null, directory);
  assert.deepEqual(await restarted.keyFor(phoneNumber), phoneKey);
  assert.equal(Date.parse(await restarted.keepWait(phoneKey, 10)), deadline);
  assert.equal(await new LoginWaitStore(null, directory).fallbackDeadline(phoneKey), deadline);
  const files = await readdir(directory);
  assert.ok(files.every(file => !file.includes('15550100123') && !file.startsWith('.pending-')));
  await restarted.clearFallback(phoneKey);
  assert.equal(await restarted.fallbackDeadline(phoneKey), 0);
});

test('a failed disk write still blocks a second attempt in the same process', async t => {
  const directory = await temporaryDirectory(t);
  const store = new LoginWaitStore(null, join(directory, 'missing'));
  const warning = t.mock.method(console, 'warn', () => {});
  const deadline = Date.parse(await store.keepWait(key, 180));
  assert.equal(await store.fallbackDeadline(key), deadline);
  assert.equal(warning.mock.callCount(), 1);
});

test('overlapping backup writes retain the longest wait for that phone only', async t => {
  const directory = await temporaryDirectory(t);
  const store = new LoginWaitStore(null, directory);
  const [longest, shorter, read] = await Promise.all([
    store.keepWait(key, 300), store.keepWait(key, 10), store.fallbackDeadline(key),
  ]);
  assert.equal(shorter, longest);
  assert.equal(read, Date.parse(longest));
  assert.equal(await store.fallbackDeadline(Buffer.alloc(32, 4)), 0);
  assert.equal(await new LoginWaitStore(null, directory).fallbackDeadline(key), read);
});

test('an unreadable deadline or invalid key fails closed without exposing a path or phone number', async t => {
  const directory = await temporaryDirectory(t);
  await writeFile(join(directory, '.login-wait-' + key.toString('hex')), 'bad');
  await writeFile(join(directory, '.telegram-login.key'), 'also bad');
  const store = new LoginWaitStore(null, directory);
  const unavailable = e => e.code === 'UNAVAILABLE' && !e.message.includes(directory) && !e.message.includes(phoneNumber);
  await assert.rejects(store.fallbackDeadline(key), unavailable);
  await assert.rejects(store.keyFor(phoneNumber), unavailable);
});

test('a wait appearing under a new lease survives a database write failure', async t => {
  t.mock.method(console, 'warn', () => {});
  const events = [];
  const fallback = {
    async keyFor() { return key; },
    async deadline() {
      events.push('read');
      return events.includes('claim') ? Date.now() + 120_000 : 0;
    },
    async keep(received, seconds) {
      assert.equal(received, key);
      assert.ok(seconds >= 119 && seconds <= 120);
      events.push('keep');
    },
  };
  const pool = { async query(sql, params) {
    if (params.length === 3) {
      events.push('claim');
      return { rowCount: 1 };
    }
    events.push(sql.includes('DELETE') ? 'release' : 'save');
    throw new Error('offline');
  } };
  const waits = new LoginWaitStore(pool, undefined, { fallback });
  const login = createGuardedLogin(pool, { waits, authorize: assert.fail });
  await assert.rejects(login({ phoneNumber }), { code: 'RESOURCE_EXHAUSTED' });
  assert.deepEqual(events, ['read', 'claim', 'read', 'save', 'keep']);
});
