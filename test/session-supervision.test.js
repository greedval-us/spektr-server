import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionSupervisor } from '../src/modules/sessions/application/session-supervisor.ts';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { invalidSession } from '../src/telegram/monitor-error.js';
import { identifySession } from '../src/modules/sessions/infrastructure/telegram/session-identity.js';
import { supervisionConfig } from '../src/config/supervision.ts';

const config = { retryMs: [5, 15, 30], tickMs: 1, probeMs: 10, maxFailures: 2, staleMs: 20, concurrency: 2 };
const identity = { accountName: 'reader', userId: '1' };
const fail = async () => { throw Object.assign(Error(), { code: 'UNAVAILABLE' }); };

test('connection wait from Telegram takes precedence over automatic and manual retries', async () => {
  const supervisor = new SessionSupervisor(config, () => 0);
  const entry = { client: { async connect() { throw { errorMessage: 'FLOOD_WAIT_120' }; } },
    cancel: Promise.withResolvers() };
  await assert.rejects(supervisor.connect('reader', () => identifySession(entry, { isStopping: () => false })));
  assert.equal(supervisor.status('reader').reconnectAt, new Date(120000).toISOString());
  let opened = false;
  await assert.rejects(supervisor.connect('reader', async () => { opened = true; }));
  assert.equal(opened, false);
});

test('invalid supervisor configuration fails before connections are opened', () => {
  assert.deepEqual(supervisionConfig({ SESSION_RETRY_MS: '5, 20' }).retryMs, [5, 20]);
  for (const value of ['0', '1,-1', '1,', '999999999999']) {
    assert.throws(() => supervisionConfig({ SESSION_RETRY_MS: value }));
  }
});

test('recovery backs off, coalesces work, and stops on revoked credentials', async () => {
  let now = 0;
  let attempts = 0;
  const supervisor = new SessionSupervisor(config, () => now);
  const reconnect = name => supervisor.connect(name, async () => {
    attempts++;
    if (attempts === 2) throw invalidSession();
    return fail();
  });
  await assert.rejects(supervisor.connect('reader', fail));
  const tick = () => supervisor.tick(reconnect, async () => 'online');
  await tick();
  assert.equal(attempts, 0);
  now = 5;
  await Promise.all([tick(), tick()]);
  assert.equal(attempts, 1);
  now = 19;
  await tick();
  assert.equal(attempts, 1);
  now++;
  await tick();
  assert.equal(supervisor.status('reader').connectionState, 'login_required');
  now += 100;
  await tick();
  assert.equal(attempts, 2);
  await supervisor.connect('reader', async () => identity);
  assert.equal(supervisor.status('reader').connectionState, 'online');
  supervisor.forget('reader');
  await tick();
  assert.equal(attempts, 2);
});

test('offline transport recovers without disturbing a healthy session or reviving deleted accounts', async () => {
  let now = 0;
  const supervisor = new SessionSupervisor(config, () => now);
  const attempts = [];
  const tick = () => supervisor.tick(async name => { attempts.push(name); }, async name => name === 'reader' ? 'offline' : 'online');
  for (const name of ['reader', 'other']) await supervisor.connect(name, async () => ({ accountName: name, userId: name }));
  now = 11;
  await tick();
  assert.equal(supervisor.status('reader').connectionState, 'recovering');
  assert.equal(supervisor.status('other').connectionState, 'online');
  supervisor.forget('reader');
  now = 30;
  await tick();
  assert.deepEqual(attempts, []);
});

test('quiet chats are healthy after a sweep, stale progress and expired previews are distinct', () => {
  let now = 100;
  const health = new SessionHealth(config.staleMs, () => now);
  health.begin();
  health.chat('chat', 'current');
  health.chat('guest', 'visitor', 1);
  health.finish();
  assert.equal(health.summary(true).collectionState, 'current');
  assert.equal(health.summary(false).collectionState, 'no_rules');
  assert.equal(health.reading('guest'), 'visitor');
  now += 21;
  assert.equal(health.summary(true).collectionState, 'stale');
  now = 1000;
  assert.equal(health.reading('guest'), 'unavailable');
  health.begin();
  health.chat('chat', 'error');
  health.chat('chat', 'current');
  health.finish();
  assert.equal(health.summary(true).failedChats, 1);
  health.begin();
  health.chat('chat', 'current');
  health.finish();
  assert.equal(health.summary(true).failedChats, 0);
});
