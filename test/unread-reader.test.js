import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { startUnreadReader } from '../src/modules/matches/infrastructure/telegram/unread-reader.js';
import { createUnreadWaitStore } from '../src/modules/matches/infrastructure/postgres/unread-waits.js';
import { createPool, migrate } from '../src/db/index.js';
import { randomUUID } from 'node:crypto';

const schedule = { sweepMs: 60000, minimumSweepGapMs: 1000, requestGapMs: 10, retryMs: 3000 };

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
