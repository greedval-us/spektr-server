import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createRequestScheduler } from '../src/telegram/request-scheduler.js';
import { telegramRequestSchedule } from '../src/config/telegram.js';

const history = 'messages.GetHistory';
const flood = () => { throw Object.assign(Error(), { errorMessage: 'FLOOD_WAIT_30' }); };
const blocked = { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 30 };

function fixture(t, settings = telegramRequestSchedule, waits = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  t.mock.method(performance, 'now', () => Date.now() - 100000);
  const connect = createRequestScheduler({ remaining: async () => 0, postpone: async () => {}, ...waits }, settings);
  const starts = [];
  const account = (id, closed = new AbortController()) => {
    const schedule = connect(id, closed.signal);
    const submit = (priority, { signal, check, method = history, send } = {}) => schedule(async () => {
      starts.push([id, performance.now()]);
      return send?.();
    }, signal, method, check, priority);
    return Object.assign(submit, { pacing: schedule.pacing });
  };
  const tick = async ms => { t.mock.timers.tick(ms); await turn(); };
  return { account, starts, tick };
}

test('ready accounts share the next slot by priority, then FIFO, even with a slow RPC', async t => {
  const { account, starts, tick } = fixture(t);
  const gate = Promise.withResolvers();
  const a = account('a');
  const pending = [a('background', { send: () => gate.promise }), a('interactive'),
    account('b')('background'), account('c')('background'), account('d')('interactive')];
  await turn();
  for (let i = 0; i < 3; i++) await tick(300);
  assert.deepEqual(starts, [['a', 0], ['d', 300], ['b', 600], ['c', 900]]);
  gate.resolve();
  await turn();
  await tick(300);
  await Promise.all(pending);
  assert.deepEqual(starts.at(-1), ['a', 1200]);
});

test('a ready retry cannot be starved by other accounts and a delayed account holds no global slot', async t => {
  const { account, starts, tick } = fixture(t);
  const a = account('a');
  const pending = [a(), a(), account('old')('retry'),
    ...Array.from({ length: 6 }, (_, i) => account(String(i))('interactive'))];
  await turn();
  for (let i = 0; i < 8; i++) await tick(300);
  await Promise.all(pending);
  assert.deepEqual(starts[5], ['old', 1500]);
  assert.deepEqual(starts.map(([, at]) => at), [0, 300, 600, 900, 1200, 1500, 1800, 2100, 2400]);
});

test('aborts and dispatch guards release a shared slot without spending it', async t => {
  const { account, starts, tick } = fixture(t);
  const closed = new AbortController();
  const cancel = new AbortController();
  let paused = false;
  await account('first')();
  const pending = [
    assert.rejects(account('closed', closed)(), { name: 'AbortError' }),
    assert.rejects(account('cancelled')('live', { signal: cancel.signal }), { name: 'AbortError' }),
    assert.rejects(account('paused')('interactive', { check() { if (paused) throw Error('paused'); } }), /paused/),
    account('ready')('retry'),
  ];
  await turn();
  closed.abort();
  cancel.abort();
  paused = true;
  await tick(300);
  assert.deepEqual(starts, [['first', 0], ['ready', 300]]);
  await Promise.all(pending);
});

test('sustained traffic slows only the busy account, and idle time restores its burst allowance', async t => {
  const { account, starts, tick } = fixture(t);
  const a = account('a');
  const jobs = Array.from({ length: 14 }, () => a('background'));
  await turn();
  for (let i = 1; i < 12; i++) await tick(1000);
  await tick(1000);
  assert.equal(starts.length, 12);
  assert.deepEqual(a.pacing(), { accountGapMs: 1500, recovering: false });
  await account('b')();
  await tick(500);
  await tick(1500);
  await Promise.all(jobs);
  assert.deepEqual(starts.slice(-3), [['b', 12000], ['a', 12500], ['a', 14000]]);
  await tick(15000);
  assert.equal(a.pacing().accountGapMs, 1000);
  await a();
  const next = a();
  await turn();
  await tick(1000);
  await next;
  assert.deepEqual(starts.at(-1), ['a', 30000]);
});

test('only real floods increase recovery, including across a reconnect, with no replay', async t => {
  const { account, starts, tick } = fixture(t);
  const closed = new AbortController();
  const a = account('a', closed);
  await assert.rejects(a('interactive', { send: flood }), blocked);
  await assert.rejects(a('interactive'), blocked);
  await tick(300);
  await account('b')();
  await tick(29700);
  await a();
  const repeated = assert.rejects(a('live', { send: flood }), blocked);
  await turn();
  await tick(1999);
  assert.deepEqual(starts.at(-1), ['a', 30000]);
  await tick(1);
  await repeated;
  closed.abort();
  await tick(30000);
  const again = account('a');
  await again();
  const next = again('interactive');
  await turn();
  await tick(3999);
  assert.equal(starts.length, 5);
  await tick(1);
  await next;
  assert.deepEqual(starts.at(-1), ['a', 66000]);
});

test('a stored wait starts recovery once and only successful data requests restore the base gap', async t => {
  const { account, tick, starts } = fixture(t, telegramRequestSchedule, { remaining: async () => 30000 });
  const a = account('a');
  await assert.rejects(a(), blocked);
  await assert.rejects(a(), blocked);
  assert.equal(starts.length, 0);
  assert.deepEqual(a.pacing(), { accountGapMs: 2000, recovering: true });
  await tick(30000);
  await a(undefined, { method: 'updates.GetState' });
  await tick(2000);
  await assert.rejects(a('live', { send: () => { throw Error('offline'); } }), /offline/);
  for (let i = 0; i < 10; i++) {
    assert.equal(a.pacing().accountGapMs, 2000);
    await tick(2000);
    await a();
  }
  assert.deepEqual(a.pacing(), { accountGapMs: 1000, recovering: false });
});

test('an earlier ready time re-arms the timer and a late timer never releases a burst', async t => {
  const { account, tick, starts } = fixture(t);
  const a = account('a');
  await a();
  const pending = [a()];
  await turn();
  await tick(100);
  pending.push(account('b')());
  await turn();
  await tick(200);
  assert.deepEqual(starts.at(-1), ['b', 300]);
  pending.push(account('c')(), account('d')());
  await turn();
  await tick(5000);
  assert.equal(starts.length, 3);
  await tick(299);
  assert.equal(starts.length, 3);
  await tick(1);
  await tick(300);
  await Promise.all(pending);
  assert.deepEqual(starts.slice(2), [['a', 5300], ['c', 5600], ['d', 5900]]);
});

test('the shared queue samples promotions at dispatch and drops closed candidates', async t => {
  const { account, starts, tick } = fixture(t);
  await account('a')();
  let priority = 'retry';
  const closed = new AbortController();
  const pending = [account('b')('live'), account('c')(() => priority),
    assert.rejects(account('d', closed)('interactive'), { name: 'AbortError' })];
  await turn();
  priority = 'interactive';
  closed.abort();
  await tick(300);
  await tick(300);
  await Promise.all(pending);
  assert.deepEqual(starts, [['a', 0], ['c', 300], ['b', 600]]);
});
