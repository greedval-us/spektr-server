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

test('a stalled identity check times out and the supervisor schedules another attempt', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const supervisor = new SessionSupervisor(config, () => 0);
  const entry = { client: { async connect() {}, getMe: () => new Promise(() => {}) }, cancel: Promise.withResolvers() };
  const attempt = supervisor.connect('reader', () => identifySession(entry, { isStopping: () => false, timeoutMs: 50 }));
  await Promise.resolve();
  t.mock.timers.tick(50);
  await assert.rejects(attempt, { code: 'UNAVAILABLE' });
  assert.equal(supervisor.status('reader').connectionState, 'recovering');
});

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

test('RPC metrics exclude local rejections and queued time and expire by minute', async () => {
  let now = 0;
  const { rpc } = new SessionHealth(60000, () => now);
  const gate = Promise.withResolvers();
  const job = rpc.track('updates.GetState', async run => { await gate.promise; return run(); },
    async () => { now += 150; return 7; });
  assert.equal(rpc.summary().queued, 1);
  now = 3000;
  gate.resolve();
  assert.equal(await job, 7);
  await assert.rejects(rpc.track('ignored', async () => { throw Error('blocked'); }, assert.fail));
  rpc.flood('updates.GetState');
  assert.deepEqual(rpc.summary(), { queued: 0, minute: 1, hour: 1, day: 1, averageMs: 150, floodWaits: 1,
    pageReads: 0, emptyPages: 0, repeatedPages: 0, cacheHits: 0,
    usage: { averageQueueMs: 3000, sharedReads: 0, probes: 1, interactive: 0, live: 0, recovery: 0, maintenance: 0, messages: 0, join: 0, fresh: 0, background: 0, retry: 0 },
    methods: [{ method: 'updates.GetState', requests: 1, floodWaits: 1 }] });
  now = 3600000;
  assert.equal(rpc.summary().hour, 0);
  assert.equal(rpc.summary().day, 1);
  now = 86400000;
  assert.equal(rpc.summary().day, 0);
});

test('a long outage cannot starve later accounts when reconnect slots are busy', async () => {
  let now = 0;
  const supervisor = new SessionSupervisor({ ...config, concurrency: 1 }, () => now);
  for (const name of ['first', 'second', 'third']) await assert.rejects(supervisor.connect(name, fail));
  const attempts = [];
  for (let i = 0; i < 3; i++) {
    now += 60;
    await supervisor.tick(async name => { attempts.push(name); await fail(); }, assert.fail);
  }
  assert.deepEqual(attempts, ['first', 'second', 'third']);
});

test('a busy reconnect slot does not starve a healthy account probe', async () => {
  let now = 0;
  const supervisor = new SessionSupervisor({ ...config, concurrency: 1 }, () => now);
  await assert.rejects(supervisor.connect('lost', fail));
  await supervisor.connect('healthy', async () => identity);
  const gate = Promise.withResolvers();
  const probes = [];
  now = 11;
  const tick = supervisor.tick(() => gate.promise, async name => { probes.push(name); return 'online'; });
  gate.resolve();
  await tick;
  assert.deepEqual(probes, ['healthy']);
});

test('jitter spreads simultaneous failures without shortening the minimum delay', async () => {
  let next = 0;
  const supervisor = new SessionSupervisor({ ...config, retryMs: [10000], jitter: 0.2 }, () => 0, () => next);
  await assert.rejects(supervisor.connect('one', fail));
  next = 0.5;
  await assert.rejects(supervisor.connect('two', fail));
  assert.equal(Date.parse(supervisor.status('one').reconnectAt), 10000);
  assert.equal(Date.parse(supervisor.status('two').reconnectAt), 11000);
});

test('identity timeout is journaled once with the failing stage', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const entry = { client: { async connect() {}, getMe: () => new Promise(() => {}) }, cancel: Promise.withResolvers() };
  const attempt = identifySession(entry, { isStopping: () => false, timeoutMs: 50, recordError: async event => events.push(event) });
  await Promise.resolve();
  t.mock.timers.tick(50);
  await assert.rejects(attempt);
  assert.equal(events.length, 1);
  assert.equal(events[0].stage, 'identity');
  assert.equal(events[0].error.name, 'TimeoutError');
});

test('one tick drains due probes with bounded concurrency even across overlapping ticks', async () => {
  let now = 0;
  const supervisor = new SessionSupervisor(config, () => now);
  for (let i = 0; i < 250; i++) await supervisor.connect(String(i), async () => identity);
  now = config.probeMs;
  let active = 0, peak = 0;
  const seen = [];
  const probe = async name => {
    seen.push(name);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return 'online';
  };
  await Promise.all([supervisor.tick(assert.fail, probe), supervisor.tick(assert.fail, probe)]);
  assert.equal(peak, config.concurrency);
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
});

test('stopping a probe batch never launches its remaining accounts', async () => {
  let now = 0;
  const supervisor = new SessionSupervisor(config, () => now);
  for (let i = 0; i < 20; i++) await supervisor.connect(String(i), async () => identity);
  now = config.probeMs;
  const gate = Promise.withResolvers();
  const seen = [];
  const tick = supervisor.tick(assert.fail, name => { seen.push(name); return gate.promise; });
  const stop = supervisor.stop();
  gate.resolve('online');
  await Promise.all([stop, tick]);
  assert.equal(seen.length, config.concurrency);
});
