import { probeSession } from '../src/modules/sessions/infrastructure/telegram/session-probe.ts';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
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
    return Object.assign(submit, { pacing: schedule.pacing, admission: schedule.admission });
  };
  const tick = async ms => { t.mock.timers.tick(ms); await turn(); };
  return { account, starts, tick };
}

test('synchronous transport setup cannot shorten either request gap', async t => {
  const {account,starts,tick} = fixture(t);
  const a = account('a');
  const jobs = [a('live',{send: () => t.mock.timers.tick(180)}),a(),account('b')()];
  await turn();
  await tick(299);
  assert.deepEqual(starts,[['a',0]]);
  await tick(1);
  await tick(699);
  assert.deepEqual(starts,[['a',0],['b',480]]);
  await tick(1);
  await Promise.all(jobs);
  assert.deepEqual(starts.at(-1),['a',1180]);
});

test('admission measures local queueing separately and expires occupied global time', async t => {
  const { account, tick, starts } = fixture(t);
  const first = account('a'), last = account('b');
  assert.equal(first.admission().localQueueP90Ms, undefined);
  const pending = [first(), first(), last()];
  await turn();
  await tick(300);
  assert.equal(last.admission().localQueueP90Ms, 0);
  await tick(700);
  await Promise.all(pending);
  assert.equal(first.admission().localQueueP90Ms, 1000);
  assert.deepEqual(starts, [['a', 0], ['b', 300], ['a', 1000]]);
  assert.equal(last.admission().schedulerSparePercent, 98);
  await tick(60000);
  assert.equal(last.admission().schedulerSparePercent, 100);
  await tick(3600000);
  assert.equal(last.admission().localQueueP90Ms, undefined);
});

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

test('a late flood from a closing connection blocks its queued replacement without consuming a global slot', async t => {
  const { account, tick, starts } = fixture(t);
  const closed = new AbortController();
  const old = account('a', closed);
  const gate = Promise.withResolvers();
  const result = assert.rejects(old('live', { send: () => gate.promise }), blocked);
  await turn();
  closed.abort();
  const replacement = account('a');
  const pending = replacement('interactive').catch(error => error);
  await turn();
  gate.reject({ errorMessage: 'FLOOD_WAIT_30' });
  await result;
  await tick(1000);
  assert.equal((await pending)?.code, 'RESOURCE_EXHAUSTED');
  await account('b')();
  assert.deepEqual(starts, [['a', 0], ['b', 1000]]);
});

test('a burst behind a flood cannot hammer a failed store or refresh write restrictions', async t => {
  const postpone = t.mock.fn(async () => { throw Error('offline'); });
  const restrictions = t.mock.fn(async () => []);
  t.mock.method(console, 'warn', () => {});
  const { account, tick, starts } = fixture(t, telegramRequestSchedule, { postpone, restrictions });
  const a = account('a');
  await assert.rejects(a('live', { send: flood }), blocked);
  await Promise.all(Array.from({ length: 100 }, () =>
    assert.rejects(a('background', { method: 'channels.JoinChannel' }), blocked)));
  assert.equal(starts.length, 1);
  assert.equal(postpone.mock.callCount(), 1);
  assert.equal(restrictions.mock.callCount(), 1);
  await tick(1000);
  await assert.rejects(a(), { retryAfterSeconds: 29 });
  assert.equal(postpone.mock.callCount(), 2);
});

test('mass disconnect drops queued accounts and keeps the next global slot for a survivor', async t => {
  const { account, tick, starts } = fixture(t);
  await account('first')();
  const controllers = Array.from({ length: 300 }, () => new AbortController());
  const pending = controllers.map((closed, i) =>
    assert.rejects(account(String(i), closed)('interactive'), { name: 'AbortError' }));
  const survivor = account('survivor')('background');
  await turn();
  for (const closed of controllers) closed.abort();
  await Promise.all(pending);
  await tick(299);
  assert.equal(starts.length, 1);
  await tick(1);
  await survivor;
  assert.deepEqual(starts, [['first', 0], ['survivor', 300]]);
});

test('a longer persisted deadline survives a reconnect even with a stale read replica', async t => {
  const { account, tick, starts } = fixture(t, telegramRequestSchedule, {
    postpone: async () => ({ remainingMs: 90000, retryAt: new Date(190000).toISOString() }),
  });
  const closed = new AbortController();
  await assert.rejects(account('a', closed)('live', { send: flood }), blocked);
  closed.abort();
  await tick(31000);
  const restored = account('a');
  await assert.rejects(restored(), { retryAfterSeconds: 59 });
  await tick(59000);
  await restored();
  assert.deepEqual(starts, [['a', 0], ['a', 90000]]);
});

test('a wave of paused accounts is ranked once per slot and spends no fairness credit', async t => {
  const { account, tick, starts } = fixture(t);
  await account('first')();
  let paused = false, ranks = 0;
  const pending = [account('old')('retry')];
  for (let i = 0; i < 250; i++) {
    const job = account(String(i))(() => { ranks++; return 'live'; },
      { check() { if (paused) throw Error('paused'); } });
    pending.push(assert.rejects(job, /paused/));
  }
  pending.push(account('data')('background'));
  await turn();
  paused = true;
  ranks = 0;
  await tick(300);
  await tick(300);
  await Promise.all(pending);
  assert.equal(ranks, 250);
  assert.deepEqual(starts, [['first', 0], ['data', 300], ['old', 600]]);
});

test('a large homogeneous wave of paused reads does not rescore survivors for every rejection', async t => {
  const { account, tick, starts } = fixture(t);
  await account('first')();
  let paused = false, ranks = 0;
  const jobs = Array.from({ length: 250 }, (_, i) => assert.rejects(
    account(String(i))(() => { ranks++; return 'background'; },
      { check() { if (paused) throw Error('paused'); } }), /paused/));
  jobs.push(account('survivor')('background'));
  await turn();
  ranks = 0;
  paused = true;
  await tick(300);
  await Promise.all(jobs);
  assert.equal(ranks, 250);
  assert.deepEqual(starts.at(-1), ['survivor', 300]);
});

test('100 accounts use 200 consecutive slots for data when queued probes become redundant', async t => {
  const { account, tick, starts } = fixture(t);
  const { globalGapMs, accountGapMs } = telegramRequestSchedule;
  const pending = [];
  let sentProbes = 0;
  for (let i = 0; i < 100; i++) {
    const schedule = account(String(i));
    const health = new SessionHealth(900000);
    health.lastRequest = 0;
    const client = {
      connected: true, updates: {},
      withDispatchCheck(check, send) { this.guard = check; return send(); },
      invoke(request) {
        return schedule('background', { method: request.className, check: this.guard, send: () => sentProbes++ });
      },
    };
    const data = () => schedule('background', { send: () => health.request() });
    pending.push(data(), probeSession({ client, health }, { probeMs: 60000, maxFailures: 2 }), data());
  }
  await turn();
  for (let n = 1; n < 200; n++) await tick(globalGapMs);
  assert.equal(sentProbes, 0);
  assert.equal(starts.length, 200);
  const last = new Map();
  for (const [index, [id, time]] of starts.entries()) {
    assert.equal(time, index * globalGapMs);
    if (last.has(id)) assert.ok(time - last.get(id) >= accountGapMs);
    last.set(id, time);
  }
  assert.equal(last.size, 100);
  await Promise.all(pending);
});

test('correlated floods slow an already queued account before the database write finishes', async t => {
  const gate = Promise.withResolvers();
  const { account, starts, tick } = fixture(t, telegramRequestSchedule, {
    postpone: async id => id === 'b' ? gate.promise : undefined,
  });
  await assert.rejects(account('a')('live', { send: flood }), blocked);
  const second = assert.rejects(account('b')('live', { send: flood }), blocked);
  const healthy = account('c');
  const pending = healthy('background');
  await turn();
  await tick(300);
  assert.deepEqual(starts, [['a', 0], ['b', 300]]);
  assert.equal(healthy.admission().slowing, true);
  await tick(374);
  assert.equal(starts.length, 2);
  await tick(1);
  gate.resolve();
  await Promise.all([second, pending]);
  assert.deepEqual(starts.at(-1), ['c', 675]);
  await tick(60000);
  assert.equal(healthy.admission().slowing, false);
});

for (const adaptive of [false, true]) {
  test('saturated account queue respects the global floor and correlated floods, adaptive=' + adaptive, async t => {
    const { account, starts, tick } = fixture(t, { ...telegramRequestSchedule, adaptive });
    const jobs = Array.from({ length: 55 }, (_, i) => {
      const submit = account(String(i));
      return i === 48 || i === 49 ? assert.rejects(submit('background', { send: flood }), blocked) : submit();
    });
    await turn();
    for (let i = 1; i < 50; i++) await tick(300);
    assert.equal(starts.length, 50);
    const gap = adaptive ? 450 : 300;
    for (let i = 50; i < 55; i++) {
      await tick(gap - 1);
      assert.equal(starts.length, i);
      await tick(1);
      assert.equal(starts.length, i + 1);
    }
    await Promise.all(jobs);
  });
}
