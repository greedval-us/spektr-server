import { SweepRetry } from '../src/modules/matches/domain/sweep-retry.ts';
import { unreadSchedule } from '../src/config/telegram.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { startUnreadReader } from '../src/modules/matches/infrastructure/telegram/unread-reader.js';
import { createUnreadWaitStore } from '../src/modules/matches/infrastructure/postgres/unread-waits.js';
import { createPool, migrate } from '../src/db/index.js';
import { randomUUID } from 'node:crypto';
import { CollectionPressure, WriteLoad } from '../src/modules/matches/application/write-load.ts';

const schedule = { sweepMs: 60000, minimumSweepGapMs: 1000, requestGapMs: 10, retryMs: 3000 };

test('write pressure holds scans and each following RPC, waking only after both queues recover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const captures = new WriteLoad({ rows: 1 });
  const replies = new WriteLoad({ rows: 1 });
  const pressure = new CollectionPressure(captures, replies);
  const calls = [];
  captures.admit(20);
  const reader = startUnreadReader({ userId: '5', schedule: { ...schedule, requestGapMs: 0 },
    pressure, isActive: () => true, waits: { remaining: async () => { calls.push('wait'); return 0; } },
    async scan({ pause, isActive }) {
      calls.push('scan');
      replies.admit(0);
      await pause();
      if (isActive()) calls.push('rpc');
    } });
  t.after(reader.stop);
  t.mock.timers.tick(0);
  await flush();
  assert.deepEqual(calls, []);
  captures.finish(1, 20, 12, true);
  await flush();
  assert.deepEqual(calls, ['wait', 'scan']);
  captures.admit(10);
  replies.finish(1, 0, 50, true);
  await flush();
  assert.deepEqual(calls, ['wait', 'scan']);
  captures.finish(1, 10, 5, true);
  await flush();
  assert.deepEqual(calls, ['wait', 'scan', 'rpc']);
});

test('stopping a paused reader needs no database recovery or Telegram wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pressure = new WriteLoad({ rows: 1 });
  pressure.admit(0);
  const reader = startUnreadReader({ userId: '5', schedule, pressure, isActive: () => true,
    waits: { remaining: assert.fail, postpone: assert.fail }, scan: assert.fail });
  t.mock.timers.tick(0);
  await flush();
  await reader.stop();
  assert.equal(pressure.paused, true);
});

test('an early timer waits for the retry deadline without losing the scheduled scan', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  let attempts = 0;
  const reader = startUnreadReader({ userId: '5', schedule, waits: { remaining: async () => 0 },
    isActive: () => true, async scan() {
      if (++attempts === 1) throw new Error('Temporarily unavailable');
    } });
  try {
    t.mock.timers.tick(0);
    await flush();
    now += schedule.retryMs - 1;
    t.mock.timers.tick(schedule.retryMs);
    await flush();
    assert.equal(attempts, 1);
    now++;
    t.mock.timers.tick(1);
    await flush();
    assert.equal(attempts, 2);
  } finally { await reader.stop(); }
});

test('an ordinary failure uses the retry interval even when successful sweeps are spaced further apart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const scan = t.mock.fn(async () => { throw new Error('temporarily unavailable'); });
  const reader = startUnreadReader({ userId: '5', waits: { remaining: async () => 0 },
    isActive: () => true, scan, schedule: { ...schedule, minimumSweepGapMs: 60_000 } });
  t.after(reader.stop);
  t.mock.timers.tick(0);
  await flush();
  t.mock.timers.tick(schedule.retryMs);
  await flush();
  assert.equal(scan.mock.callCount(), 2);
});

test('a paused reader preserves the inbox and resumes on a later wake', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let enabled = false;
  const scan = t.mock.fn(async () => {});
  const reader = startUnreadReader({ userId: '5', schedule, waits: { remaining: async () => 0 },
    isActive: () => enabled, scan });
  try {
    t.mock.timers.tick(0);
    await flush();
    assert.equal(scan.mock.callCount(), 0);
    enabled = true;
    reader.wake();
    t.mock.timers.tick(0);
    await flush();
    assert.equal(scan.mock.callCount(), 1);
  } finally { await reader.stop(); }
});

test('PostgreSQL retains the longest unread wait for the affected identity', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = 'test_unread_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(pool);
    const waits = createUnreadWaitStore(pool);
    const first = await waits.postpone('123', 300);
    const second = await waits.postpone('123', 2);
    assert.equal(second.retryAt, first.retryAt);
    assert.ok(second.remainingMs > 290000 && second.remainingMs <= 300000);
    assert.ok(await createUnreadWaitStore(pool).remaining('123') > 290000);
    assert.equal(await waits.remaining('124'), 0);
  } finally {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});

test('wakes coalesce per session, and a Telegram deadline survives a new reader', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let until = 0;
  const waits = {
    remaining: async () => Math.max(0, until - Date.now()),
    async postpone(id, seconds) {
      assert.equal(id, '79');
      until = Date.now() + seconds * 1000;
    },
  };
  let calls = 0;
  const first = Promise.withResolvers();
  const start = () => startUnreadReader({ userId: '79', schedule, waits, isActive: () => true,
    async scan() {
      calls++;
      if (calls === 1) {
        await first.promise;
        throw Object.assign(new Error(), { errorMessage: 'FLOOD_WAIT_12' });
      }
    },
  });
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await flush();
  }
  let reader = start();
  await tick(0);
  reader.wake();
  reader.wake();
  await tick(2000);
  assert.equal(calls, 1);
  first.resolve();
  await flush();
  assert.equal(until, Date.now() + 12000);
  await reader.stop();
  reader = start();
  await tick(0);
  reader.wake();
  await tick(11999);
  assert.equal(calls, 1);
  await tick(1);
  assert.equal(calls, 2);
  await reader.stop();
  reader.wake();
  await tick(schedule.sweepMs);
  assert.equal(calls, 2);
});

test('a backlog accelerates only to the minimum sweep interval', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let scans = 0;
  const health = { begin() {}, finish() {}, get hasBacklog() { return scans === 1; } };
  const reader = startUnreadReader({ userId: '5', schedule, health, waits: { remaining: async () => 0 },
    isActive: () => true, scan: async () => { scans++; } });
  try {
    for (const ms of [0, 999, 1, 1000]) {
      t.mock.timers.tick(ms);
      await flush();
      assert.equal(scans, Date.now() < 1000 ? 1 : 2);
    }
  } finally { await reader.stop(); }
});

test('a mid-sweep disconnect retries after transport recovery without an incoming push', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let connected = true;
  let scans = 0;
  const reader = startUnreadReader({ userId: '5', schedule, isActive: () => connected,
    waits: { remaining: async () => 0 }, async scan() { if (++scans === 1) connected = false; } });
  t.after(reader.stop);
  t.mock.timers.tick(0);
  await flush();
  t.mock.timers.tick(schedule.retryMs);
  await flush();
  assert.equal(scans, 1);
  connected = true;
  t.mock.timers.tick(schedule.retryMs);
  await flush();
  assert.equal(scans, 2);
});

test('jitter spreads retries even at the cap, and success resets the exponential delay', () => {
  const early = new SweepRetry(unreadSchedule, () => 0);
  const late = new SweepRetry(unreadSchedule, () => 1);
  assert.deepEqual([early.readDelay(), late.readDelay()], [750, 1500]);
  for (const expected of [30000, 60000, 120000, 240000, 250000, 250000]) {
    assert.equal(early.nextDelay(), expected);
    assert.equal(late.nextDelay(), expected * 1.2);
  }
  early.reset();
  assert.equal(early.nextDelay(), 30000);
});

test('reader logs the actual retry deadline and repeated wakes cannot bypass backoff', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(line));
  const reader = startUnreadReader({ userId: '5', accountName: 'work', isActive: () => true,
    schedule: { ...schedule, maxRetryMs: 12000 }, waits: { remaining: async () => 0 },
    async scan({ trace }) {
      trace.stage = 'dialogs';
      const error = { errorMessage: 'RPC_CALL_FAIL', code: 500, message: 'private data' };
      trace.rpc(error, 'messages.GetDialogs', 2);
      throw error;
    } });
  t.after(reader.stop);
  t.mock.timers.tick(0);
  await flush();
  reader.wake();
  t.mock.timers.tick(3000);
  await flush();
  reader.wake();
  t.mock.timers.tick(5999);
  await flush();
  assert.equal(logs.length, 2);
  assert.match(logs[0], /telegram.unread.scan.failed.*"work"/);
  assert.doesNotMatch(logs.join(''), /private data/);
  const [a, b] = logs.map(line => JSON.parse(line.slice(line.indexOf('{'))));
  assert.notEqual(a.scanId, b.scanId);
  assert.equal(a.method, 'messages.GetDialogs');
  assert.equal(a.code, 'RPC_CALL_FAIL');
  assert.equal(a.attempt, 2);
  assert.equal(a.retryAt, new Date(3000).toISOString());
  assert.equal(b.retryAt, new Date(9000).toISOString());
  t.mock.timers.tick(1);
  await flush();
  assert.equal(logs.length, 3);
});

test('shutdown cancels a pending RPC retry without logging another failed sweep', async t => {
  const paused = Promise.withResolvers();
  let resumed = false;
  const warn = t.mock.method(console, 'warn', () => {});
  const reader = startUnreadReader({ userId: '5', schedule: { ...schedule, readRetryMs: 60000 },
    isActive: () => true, waits: { remaining: async () => 0 },
    async scan({ retryPause }) {
      paused.resolve();
      await retryPause();
      resumed = true;
    } });
  const hold = setTimeout(() => paused.reject(Error('reader did not start')), 2000);
  try {
    await paused.promise;
    await reader.stop();
    assert.equal(resumed, false);
    assert.equal(warn.mock.callCount(), 0);
  } finally { clearTimeout(hold); }
});

test('synchronous wake during wait lookup never starts overlapping scans or bypasses retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const blocked = Promise.withResolvers();
  let lookups = 0;
  let scans = 0;
  const reader = startUnreadReader({ userId: '5', schedule, isActive: () => true,
    waits: { async remaining() {
      if (++lookups === 1) reader.wake();
      return 0;
    } },
    async scan() {
      scans++;
      await blocked.promise;
      throw Error('temporary');
    } });
  try {
    t.mock.timers.tick(0);
    await flush();
    t.mock.timers.tick(1);
    await flush();
    assert.equal(scans, 1);
    blocked.resolve();
    await flush();
    t.mock.timers.tick(schedule.retryMs - 1);
    await flush();
    assert.equal(scans, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(scans, 2);
  } finally { blocked.resolve(); await reader.stop(); }
});

test('a disconnected session consumes its expired collection deadline only once',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let online=true, scans=0, polls=0;
  const scan=Object.assign(async()=>{scans++;},{nextDelay:()=>15000});
  const reader=startUnreadReader({userId:'5',schedule,waits:{remaining:async()=>0},scan,
    isActive(){polls++;return online;}});
  t.after(reader.stop);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(scans,1);
  online=false;
  t.mock.timers.tick(15000);
  await flush();
  const before=polls;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(polls,before);
  online=true;
  t.mock.timers.tick(schedule.retryMs-1);
  await flush();
  assert.equal(scans,2);
});
