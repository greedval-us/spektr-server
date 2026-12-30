import assert from 'node:assert/strict';
import test from 'node:test';
import { JoinCandidates } from '../src/modules/targets/domain/join-candidates.ts';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { replacementLoad } from '../src/modules/targets/domain/assignment-plan.ts';

const account = (accountName, options) => ({
  accountName, acceptsJoins: true, atCapacity: false, restricted: false, paced: false, ...options,
});
const target = (status = 'pending', owner = null) => ({ id: '1', account: owner, status });

const measured = (name, changes = {}, waiting = 0) => account(name, { groups: 30, waiting,
  secondsSinceJoin: 9000, workload: { requests: 180, messages: 0, delay: 0, suspended: false, stalled: 0,
    pressure: 'normal', fresh: 0, warming: false, localQueueP90Ms: 500, schedulerSparePercent: 30,
    monitoredChannels: 20, sweepSeconds: 240, capacity: 25, requestsPerFreshCheck: 2, accountGapMs: 1000,
    ...changes } });
const assignment = (rows, pending = 100) => new JoinCandidates(rows, new Set(),
  { pending, oldestSeconds: 86400, secondsSinceAssignment: 10000 });

test('040 recent check throughput limits admission even when theoretical capacity is ample', () => {
  const speed = { observedSeconds: 300, requests5m: 40, freshChecks5m: 4, oldestUncheckedSeconds: 100 };
  const queue = assignment([measured('slow', { ...speed, freshChecks5m: 3 }), measured('ready', speed, 2)]);
  assert.equal(queue.plan.next, 'ready');
  assert.equal(queue.plan.allocations.get('slow').reason, 'deadline_risk');
  assert.equal(queue.plan.allocations.get('ready').planned, 2);
  for (const changes of [{ freshChecks5m: 0 }, { oldestUncheckedSeconds: 1800 }]) {
    const guarded = assignment([measured('reader', { ...speed, ...changes })]);
    assert.equal(guarded.plan.next, undefined);
    assert.equal(guarded.assign(target('joining', 'reader')).accountName, 'reader');
  }
  assert.equal(assignment([measured('cold', { ...speed, observedSeconds: 59, freshChecks5m: 0 })]).plan.next, 'cold');
});

test('040 age, RPC bursts and observed sweep speed break ties between equal-size accounts', () => {
  const base = { observedSeconds: 300, requests5m: 30, freshChecks5m: 18, oldestUncheckedSeconds: 20 };
  const light = measured('light', base);
  for (const delta of [{ oldestUncheckedSeconds: 220 }, { freshChecks5m: 5 }, { requests5m: 100 }]) {
    const busy = measured('busy', { ...base, ...delta });
    assert.equal(assignment([busy, light]).plan.next, 'light');
    assert.ok(replacementLoad(busy.workload) > replacementLoad(light.workload));
  }
  assert.equal(replacementLoad({ ...light.workload, suspended: true }), null);
  assert.equal(replacementLoad({ ...light.workload, oldestUncheckedSeconds: 1801 }), null);
});

test('039 fresh coverage risk blocks only new assignments, even under the critical recovery exception', () => {
  for (const pressure of ['normal', 'elevated', 'high', 'critical']) {
    for (const change of [{ atRisk: 1 }, { overdue300s: 1 }, { capacity: 20 }, { sweepSeconds: 286 },
      { sweepSeconds: 301 }, { requestsPerFreshCheck: 16, accountGapMs: 4000 }]) {
      const q = assignment([measured('owner', { pressure, ...change })]);
      assert.equal(q.plan.allocations.get('owner').reason, 'deadline_risk', JSON.stringify(change));
      assert.equal(q.plan.allocations.get('owner').planned, 0);
      assert.equal(q.assign(target()), null);
      assert.equal(q.assign(target('joining', 'owner')).accountName, 'owner');
      assert.equal(q.assign(target('awaiting_approval', 'owner')).readOnly, true);
      assert.equal(q.plan.limited, false);
    }
    const recovered = assignment([measured('owner', { pressure, sweepSeconds: 285 })]);
    assert.equal(recovered.assign(target()).accountName, 'owner');
    assert.equal(recovered.plan.allocations.get('owner').planned, 1);
  }
});

test('039 waiting applications use forecast slots and surplus quotas move to eligible readers', () => {
  const rows = [measured('small', { capacity: 22, sweepSeconds: 180 }, 1), measured('large', { capacity: 35, sweepSeconds: 180 }),
    measured('busy', { capacity: 21 }, 1)];
  const q = assignment(rows, 8);
  const shares = names => names.map(name => q.plan.allocations.get(name).planned);
  assert.deepEqual(shares(['small', 'large', 'busy']), [1, 7, 0]);
  assert.equal(q.plan.allocations.get('busy').reason, 'deadline_risk');
  assert.equal(q.plan.next, 'large');
  const all = assignment(rows, 100000);
  assert.equal(all.plan.allocations.get('small').planned, 1);
  assert.equal(all.plan.allocations.get('large').planned, 13);
  assert.equal(all.plan.allocations.get('busy').planned, 0);
});

test('039 RPC price and actual checks limit the projected cycle, missing estimates leave prior guards in place', () => {
  const costly = measured('costly', { sweepSeconds: 120, requestsPerFreshCheck: 9 });
  const light = measured('light', { sweepSeconds: 120, requestsPerFreshCheck: 2 });
  assert.equal(assignment([costly, light]).plan.next, 'light');
  const boundary = { requestsPerFreshCheck: 12, accountGapMs: 5000 };
  assert.equal(assignment([measured('reader', boundary)]).plan.allocations.get('reader').planned, 1);
  assert.equal(assignment([measured('reader', { ...boundary, accountGapMs: 5001 })]).plan.next, undefined);
  for (const sweepSeconds of [undefined, Infinity, NaN]) {
    const unknown = { capacity: undefined, sweepSeconds, requestsPerFreshCheck: undefined };
    assert.equal(assignment([measured('reader', unknown)]).plan.next, 'reader');
    for (const pause of [{ suspended: true }, { recovering: true }, { slowing: true }, { schedulerSparePercent: 9 }]) {
      assert.equal(assignment([measured('reader', { ...unknown, ...pause })]).plan.next, undefined);
    }
  }
});

test('039 recent coverage restores assignment to a quiet reader with spare slots after a delayed check', async () => {
  let now = 0;
  const health = new SessionHealth(900000, () => now);
  health.rpc.pacing = () => ({ accountGapMs: 1000, recovering: false });
  health.rpc.admission = () => ({ schedulerSparePercent: 60, localQueueP90Ms: 100,
    globalGapMs: 300, activeAccounts: 2, slowing: false });
  health.discussionIndex(new Map([['channel', { entity: {} }]]), new Map(), false);
  const queue = () => assignment([account('reader', { workload: health.workload() })]);
  now = 301000;
  assert.equal(queue().plan.allocations.get('reader').reason, 'deadline_risk');
  health.discussionCheck('channel', 2, false);
  assert.equal(queue().plan.next, undefined);
  await health.rpc.track('messages.GetHistory', run => run(), async () => []);
  health.discussionCheck('channel', 1, true);
  health.finish();
  assert.equal(health.workload().freshChecks5m, 1);
  assert.equal(queue().plan.next, 'reader');
  now += 301000;
  assert.equal(queue().plan.next, undefined);
  health.comments('channel', 'unavailable');
  assert.equal(queue().plan.next, 'reader');
});

test('a shared P90 surge permits one light reader only after global spare capacity returns', () => {
  const health = new SessionHealth(900000);
  let spare = 1;
  health.rpc.pressure = () => 'critical';
  health.rpc.admission = () => ({ schedulerSparePercent: spare, localQueueP90Ms: 1100, slowing: false });
  health.rpc.waitTimes.add(16000);
  health.recordSweep({ discussionChannels: 17, deferredDiscussions: 0, sweepRequests: 34, idleDiscussions: 0, idleForums: 0 });
  health.finish();
  const plan = (overrides = {}, since = 900, elapsed = 9000) => new JoinCandidates(Array.from({ length: 13 }, (_, i) =>
    account(String(i), { groups: i < 7 ? 85 : 35, secondsSinceJoin: elapsed,
      workload: { ...health.workload(), ...overrides } })),
  new Set(), { pending: 237, oldestSeconds: 360000, secondsSinceAssignment: since });
  assert.equal(plan().plan.allocations.get('7').reason, 'global_capacity');
  assert.equal(plan().assign(target()), null);
  assert.equal(plan().assign(target('assigned', '7')), null);
  assert.equal(plan().assign(target('awaiting_approval', '7')).readOnly, true);
  spare = 10;
  const summary = health.summary(true);
  assert.deepEqual([summary.requestWait.p90Ms, summary.localQueueP90Ms, summary.schedulerSparePercent], [16000, 1100, 10]);
  for (const pressure of ['high', 'critical']) {
    const readers = plan({ pressure });
    assert.equal(readers.assign(target()).accountName, '7');
    assert.equal(readers.plan.limited, true);
    assert.equal([...readers.plan.allocations.values()].reduce((n, a) => n + a.planned, 0), 1);
    assert.equal(plan({ pressure }, 899).plan.next, undefined);
    assert.equal(plan({ pressure }, 900, 8999).plan.next, undefined);
    for (const change of [{ warming: true }, { stalled: 1 }, { slowing: true }, { suspended: true },
      { recovering: true }, { localQueueP90Ms: 5001 }, { localQueueP90Ms: undefined }, { fresh: 181 }, { delay: 901 }]) {
      assert.equal(plan({ pressure, ...change }).assign(target()), null, JSON.stringify(change));
    }
  }
});

test('queue uses the load order unless a prior assignment is still eligible', () => {
  const candidates = new JoinCandidates([
    account('paused', { acceptsJoins: false }), account('busy', { paced: true }),
    account('free'), account('existing'),
  ]);
  assert.deepEqual(candidates.joinAccounts, ['free', 'existing']);
  assert.equal(candidates.canCheckNewTargets, true);
  assert.deepEqual(candidates.assign(target()), { id: '1', accountName: 'free', previousAccount: null, readOnly: false });
  assert.equal(candidates.assign(target('assigned', 'existing')).accountName, 'existing');
  assert.equal(candidates.assign(target('assigned', 'paused')).accountName, 'free');
  assert.equal(candidates.assign(target('assigned', 'offline')).accountName, 'free');
  assert.equal(candidates.assign(target('joining', 'offline')), null);
  assert.equal(candidates.assign(target('joining', 'existing')).accountName, 'existing');
});

test('approval checks stay with the original applicant even when all writers are paced', () => {
  const candidates = new JoinCandidates([
    account('full', { atCapacity: true }), account('restricted', { restricted: true }),
    account('reader', { acceptsJoins: false }), account('busy', { paced: true }),
  ]);
  assert.equal(candidates.canCheckNewTargets, false);
  assert.equal(candidates.assign(target()), null);
  assert.deepEqual(candidates.approvalAccounts, ['full', 'restricted', 'reader', 'busy']);
  for (const name of candidates.approvalAccounts) {
    assert.deepEqual(candidates.assign(target('awaiting_approval', name)),
      { id: '1', accountName: name, previousAccount: name, readOnly: true });
  }
  assert.equal(candidates.assign(target('awaiting_approval', null)), null);
  assert.equal(candidates.assign(target('awaiting_approval', 'offline')), null);
});

test('only a usable reader can inspect an unassigned target without a writer', () => {
  const blocked = [account('full', { atCapacity: true }), account('restricted', { restricted: true })];
  for (const rows of [[], blocked]) {
    const candidates = new JoinCandidates(rows);
    assert.equal(candidates.canCheckNewTargets, false);
    assert.equal(candidates.assign(target()), null);
  }
  const readers = new JoinCandidates([...blocked, account('paused', { acceptsJoins: false })]);
  assert.equal(readers.canCheckNewTargets, true);
  assert.deepEqual(readers.assign(target()), { id: '1', accountName: 'paused', previousAccount: null, readOnly: true });
});
