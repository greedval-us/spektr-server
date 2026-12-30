import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscussionCadence } from '../src/modules/matches/domain/discussion-cadence.ts';
import { DiscussionProgress } from '../src/modules/matches/domain/discussion-progress.ts';
import { DiscussionRotation } from '../src/modules/matches/domain/discussion-rotation.ts';
import { FreshCommentPlanner } from '../src/modules/matches/domain/fresh-comment-planner.ts';
import { SweepBudget } from '../src/modules/matches/domain/sweep-budget.ts';
import { AssignmentPlan } from '../src/modules/targets/domain/assignment-plan.ts';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { readInRounds } from '../src/modules/matches/infrastructure/telegram/history-rounds.ts';
import { DiscussionChecks } from '../src/modules/matches/infrastructure/telegram/discussion-checks.ts';
import { IdleChecks } from '../src/modules/matches/domain/idle-checks.ts';
import { Api, utils } from 'teleproto';

test('038 a recovery pass samples one fresh page without expanding its request budget', () => {
  const budget = new SweepBudget();
  budget.prioritizeFirstPass();
  assert.equal(budget.recentLimit(),1);
  assert.equal(budget.recentLimit(true),1);
  for (let i=0; i<96; i++) {
    assert.equal(budget.available(true), true);
    budget.request(true);
  }
  assert.equal(budget.available(true), false);
  assert.equal(budget.available(false), true);
});

test('repeated short bursts speed up polling, inactivity backs off and a version change cancels it', () => {
  let now = 0;
  const cadence = new DiscussionCadence(() => now);
  cadence.complete('feed', 7, 'v');
  assert.equal(cadence.delay(), 60_000);
  now += 15_000;
  cadence.complete('feed', 7, 'v');
  assert.equal(cadence.delay(), 30_000);
  for (const minutes of [5, 10, 20, 30, 30]) {
    now += cadence.delay();
    cadence.complete('feed', 0, 'v');
    assert.equal(cadence.delay(), minutes * 60_000);
  }
  assert.equal(cadence.skip('feed', 'changed'), false);
  cadence.complete('feed', 0, 'changed');
  assert.equal(cadence.delay(), 300_000);
});

test('037 renewed capacity shortens quiet waits without extending an existing deadline', () => {
  let now = 0;
  const cadence = new DiscussionCadence(() => now);
  cadence.complete('quiet', 0, 'same');
  now = 300000;
  cadence.complete('quiet', 0, 'same');
  assert.equal(cadence.delay(), 600000);
  now += 180000;
  cadence.shortenQuietWaits();
  assert.equal(cadence.delay(), 60000);
  now += 60000;
  assert.deepEqual(cadence.due(), ['quiet']);
  cadence.complete('quiet', 0, 'same', true);
  assert.equal(cadence.delay(), 240000);
  cadence.complete('busy', 100, 'new', true);
  assert.equal(cadence.delay(), 15000);
});

test('a late poll can borrow fresh turns during a slow sweep without increasing the request budget', () => {
  let clock = 0;
  const cadence = new DiscussionCadence(() => clock);
  const budget = new SweepBudget();
  budget.limitRecovery();
  cadence.complete('feed', 0);
  for (const [seconds, count] of [[0,8],[60,16],[180,24],[900,24]]) {
    clock = (300 + seconds) * 1000;
    budget.prioritizeFresh(cadence.overdueSeconds());
    while (budget.canRefresh) budget.request(true, true);
    assert.equal(budget.requests, count);
  }
  assert.equal(budget.recentLimit(true), 1);
  for (let i = 0; i < 72; i++) {
    assert.equal(budget.available(true), true);
    budget.request(true);
  }
  assert.equal(budget.available(true), false);
  assert.equal(budget.requests, 96);
});

test('a deadline and a recovering head get turns during a push storm, with repeat checks in one sweep', () => {
  let now = 100_000;
  const cadence = new DiscussionCadence(() => now);
  const progress = new DiscussionProgress(() => now);
  cadence.complete('quiet', 0);
  now += 300_000;
  progress.history('busy', 'g', 100, 1, true);
  const pushes = new Set(['one', 'two', 'three']);
  const next = new FreshCommentPlanner(cadence).queue(new Set([...pushes, 'quiet', 'busy']), pushes,
    () => progress.waiting().filter(id => progress.due(id)), () => now);
  assert.deepEqual([next(), next(), next()], ['one', 'quiet', 'busy']);
  progress.recent('busy', 'g', 300, 25);
  cadence.complete('quiet', 0);
  assert.deepEqual([next(), next(), next()], ['two', 'three', undefined]);
  now += 12_000;
  assert.equal(progress.nextCheckMs(), 3000);
  now += 3000;
  assert.equal(next(), 'busy');
});

test('036 skips redundant timed polls while first visits wait, reserving extra slots for new signals', t => {
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const checks=new DiscussionChecks(), progress=new DiscussionProgress();
  const budget=new SweepBudget();
  budget.limitRecovery();
  const signals=new Set();
  const dialogs={pending:[],discussions:new Map(['first','timer','unseen'].map(id=>[id,{id}])),versions:new Map()};
  checks.prepare(dialogs,new Set(),progress,new IdleChecks([]));
  checks.complete('timer','group',1);
  checks.started('timer');
  now+=310000;
  const sweep=checks.sweep(progress);
  const cold=checks.refreshes(sweep,budget,signals,[],['first']);
  assert.equal(cold(),undefined);
  checks.started('unseen');
  const warm=checks.refreshes(sweep,budget,signals,[],['first']);
  assert.equal(warm().id,'timer');
  checks.refreshed('timer',1);
  now+=310000;
  assert.equal(warm(),undefined);
  for(let i=0;i<8;i++) budget.request(true,true);
  signals.add('first');
  assert.equal(warm().id,'first');
  assert.equal(budget.canPoll,false);
  assert.equal(budget.canRefresh,true);
});

test('a long first sweep releases overdue timers after 15 minutes within the ordinary poll budget', t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const checks = new DiscussionChecks(), progress = new DiscussionProgress();
  const budget = new SweepBudget();
  budget.limitRecovery();
  const dialogs = { pending: [], discussions: new Map(['first', 'timer', 'unseen'].map(id => [id, { id }])), versions: new Map() };
  checks.prepare(dialogs, new Set(), progress, new IdleChecks([]));
  const next = checks.refreshes(checks.sweep(progress), budget, new Set(), [], ['first']);
  checks.started('timer');
  checks.complete('timer', 'group', 1);
  checks.visited('timer');
  now += 899999;
  assert.equal(next(), undefined);
  now++;
  assert.equal(next()?.id, 'timer');
  checks.refreshed('timer', 1);
  for (let i = 0; i < 8; i++) budget.request(true, true);
  now += 310000;
  assert.equal(next(), undefined);
});

test('under pressure repeat checks leave first visits in rotation and cannot move its cursor', () => {
  const ids = Array.from({ length: 59 }, (_, i) => String(-i - 1));
  const due = ids.slice(30);
  const rotation = new DiscussionRotation(ids, '-2', 16, new Set(), new Set(), undefined, 4, due);
  assert.deepEqual(rotation.selected, [...due.slice(0, 2), ...ids.slice(2, 16)]);
  assert.deepEqual([...rotation.rotating], ids.slice(2, 16));
});

test('a recovering channel outside the priority quota stays eligible for a checkpoint', () => {
  const ids = Array.from({ length: 40 }, (_, i) => String(-i - 1));
  const progress = new DiscussionProgress();
  for (const id of ids.slice(-4)) progress.history(id, 'g', 100, 1, true);
  const rotation = new DiscussionRotation(ids, null, 16, new Set(), new Set(ids.slice(10, 20)),
    progress, 4, [ids[20]]);
  assert.equal(rotation.selected.includes(ids.at(-1)), false);
  assert.equal(rotation.recent.includes(ids.at(-1)), false);
});

test('expensive live discussions cannot exhaust every sweep before the rotation advances', async () => {
  const discussions = new Map(Array.from({ length: 54 }, (_, i) => {
    const entity = new Api.Channel({ id: BigInt(i + 1) });
    return [utils.getPeerId(entity), { entity, discussion: true }];
  }));
  const seen = new Set();
  let after = null;
  for (let pass = 0; pass < discussions.size; pass++) {
    const budget = new SweepBudget();
    const changes = new Set([...discussions.keys()].slice(15));
    const rotation = new DiscussionRotation(discussions.keys(), after, 16, new Set(), changes);
    await readInRounds({ pending: [], discussions }, {
      visitors: [], after: null, priority: new Set(), replay: async () => {}, rotation,
      available: () => budget.available(true), availableHistory: () => true,
      savePosition: async id => { after = id; },
      readPage: async task => {
        seen.add(utils.getPeerId(task.entity));
        for (let i = 0; i < 8; i++) budget.thread();
        return [];
      },
    });
  }
  assert.equal(seen.size, discussions.size);
});

test('a long cheap sweep can expand, with headroom proportional to measured cost', () => {
  const budget = new SweepBudget();
  for (let i = 0; i < 32; i++) budget.request(true);
  assert.equal(budget.nextLimit(16, 120_000, false), 24);
  assert.equal(budget.nextLimit(16, 120_000, true), 32);
  for (let i = 0; i < 32; i++) budget.request(true);
  assert.equal(budget.nextLimit(16, 120_000, true), 20);
  for (let i = 0; i < 16; i++) budget.request(true);
  assert.equal(budget.nextLimit(16, 120_000, true), 16);
});

test('out-of-turn polls leave most of the RPC budget to history even under pressure', () => {
  for (const limit of [24, 8]) {
    const budget = new SweepBudget();
    if (limit === 8) budget.limitRecovery();
    for (let i = 0; i < limit; i++) {
      assert.equal(budget.canRefresh, true);
      budget.request(true, true);
    }
    assert.equal(budget.canRefresh, false);
    for (let i = limit; i < 96; i++) {
      assert.equal(budget.available(true), true);
      budget.request(true);
    }
    assert.equal(budget.available(true), false);
    assert.equal(budget.available(false), true);
  }
});

test('slow RPCs affect equal readers, a delayed backlog blocks new work and clears on recovery', () => {
  const health = new SessionHealth(900_000);
  health.rpc.waitTimes.add(4000);
  health.recordSweep({ discussionChannels: 59, deferredDiscussions: 28, sweepRequests: 60, idleDiscussions: 0, idleForums: 0 });
  health.discussions.history('feed', 'g', 100, 100, true);
  health.discussions.recent('feed', 'g', 300, 500, 720);
  health.finish();
  const work = health.workload();
  assert.deepEqual([work.queueMs, work.fresh, work.deferred], [4000, 720, 28]);
  const plan = workloads => new AssignmentPlan(workloads.map((workload, i) => ({
    accountName: String(i), groups: 40, paced: false, workload,
  })), { pending: 100, oldestSeconds: 10000 });
  const fast = { ...work, deferred: 0, fresh: 0 };
  const batch = plan([work, { ...fast, rpcMs: 1600 }, fast]);
  assert.equal(batch.next, '2');
  assert.equal(batch.allocations.get('0').reason, 'capacity');
  assert.equal(batch.allocations.get('0').planned, 0);
  assert.ok(batch.allocations.get('1').load > batch.allocations.get('2').load);
  assert.equal(plan([{ ...work, fresh: 0 }]).next, '0');
});
