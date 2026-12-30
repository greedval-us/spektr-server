import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { createMonitoring } from '../src/modules/monitoring/service.ts';
import { discussionCoverage, measureCollection } from '../src/modules/monitoring/collection-metrics.ts';
import { publicationWindow } from '../src/modules/monitoring/comment-delivery.ts';

const dialogs = (...ids) => new Map(ids.map(id => [id, { entity: {} }]));
const snapshot = (...sessions) => discussionCoverage(new Set(sessions));
const minute = 60_000;

test('coverage ages overlap and only a successful head check resets them, even across idle and partial scans', () => {
  let now = 0;
  const h = new SessionHealth(900_000, () => now);
  h.discussionNotification('b');
  h.discussionIndex(dialogs('a'), new Map(), true);
  assert.equal(snapshot(h), undefined);
  const all = dialogs('a', 'b', 'c', 'd');
  all.set('private', { entity: { noforwards: true } });
  h.discussionIndex(all, dialogs('a', 'c'), false);
  now = 5 * minute;
  h.discussionCheck('b', 1, true);
  now = 10 * minute;
  h.discussionCheck('c', 3, true);
  now = 12 * minute;
  h.discussionCheck('d', 2, true);
  now = 15 * minute;
  h.discussionCheck('a', 4, false);
  h.discussionCheck('private', 8, true);
  h.begin();
  h.comments('a', 'current');
  h.discussionIndex(dialogs('c'), dialogs('c'), true);
  h.finish();
  const coverage = snapshot(h);
  assert.deepEqual(coverage, {
    total: 4, withoutCounters: 2, withoutNotifications: 3,
    unchecked3m: 4, unchecked5m: 3, unchecked10m: 2, unchecked15m: 1,
    unchecked180s: 3, unchecked210s: 3, unchecked240s: 3, unchecked300s: 2, unchecked1800s: 0,
    oldestUncheckedSeconds: 900, atRisk: 4, risks: ['overdue'], sweepSeconds: 1200,
    requests5m: 0, checks5m: 2, discussionRequests5m: 6, freshChecks5m: 1,
    checks: 4, discussionRequests: 10, requestsPerCheck: 2.5, requests: 0,
    cacheHits: 0, queuedRequests: 0, queueBusyPercent: 0, averageQueueMs: 0, observedSeconds: 900,
  });
  h.discussionIndex(dialogs('b'), dialogs('b'), false);
  assert.equal(snapshot(h).total, 1);
  assert.equal(snapshot(h).withoutCounters, 0);
  assert.equal(snapshot(h).withoutNotifications, 0);
  now = 60 * minute;
  assert.equal(snapshot(h).withoutNotifications, 1);
  now = 75 * minute;
  assert.equal(snapshot(h).checks, 0);
  assert.equal(snapshot(h).requestsPerCheck, undefined);
  assert.equal(snapshot(h).observedSeconds, 3600);
});

test('040 separates actual dispatch from the response, and measures only successive successful group checks', async () => {
  let now = 1000;
  const h = new SessionHealth(900_000, () => now);
  h.discussionIndex(dialogs('a','b'), new Map(), false);
  await h.rpc.track('messages.GetHistory', send => { now += 750; return send(); }, async () => { now += 120; });
  h.discussionCheck('a',1,true);
  assert.equal(snapshot(h).averageCheckIntervalMs, undefined);
  assert.equal(snapshot(h).averageQueueMs, 750);
  assert.equal(snapshot(h).averageResponseMs, 120);
  now += 300000;
  h.discussionCheck('a',1,false);
  now += 1500000;
  assert.equal(snapshot(h).unchecked1800s, 1);
  now++;
  assert.equal(snapshot(h).unchecked1800s, 2);
  h.discussionCheck('a',2,true);
  now += 10001;
  h.discussionCheck('a',2,true);
  assert.equal(snapshot(h).averageCheckIntervalMs,905001);
  assert.equal(snapshot(h).maximumCheckIntervalMs,1800001);
  assert.equal(h.delayEvidence('a',1871,1800000),'unchecked');
  assert.equal(h.delayEvidence('a',1872,1800000),'unknown');
  assert.equal(h.delayEvidence('other',1871,1800000),'unknown');
  h.wait(300000);
  assert.equal(h.delayEvidence('b',now,300000),'waiting');
  now += 3600001;
  assert.equal(snapshot(h).maximumCheckIntervalMs,undefined);
  assert.equal(snapshot(h).averageResponseMs,undefined);
});

test('040 late arrivals use evidence for the detecting account only and never expose identities on the wire', async () => {
  let now = 1000;
  const a = new SessionHealth(900_000, () => now);
  const b = new SessionHealth(900_000, () => now);
  a.discussionIndex(dialogs('-12'),new Map(),false);
  b.wait(300000);
  now += 1800001;
  a.discussionCheck('-12',2,true);
  const delivery = await publicationWindow({ query: async () => ({ rows: [{
    fromAt: new Date(1000), untilAt: new Date(now), count: 5, onTime: 1, within5m: 0,
    misses: ['1','2','3','4'].map(session => ({ session, channel:'-12', sent:1000, late30m:true })),
  }] }) });
  const list = async () => ['1','2'].map(userId => ({
    accountName: 'test' + userId, userId, chatId:'-12', mode:'all', pending:0, exhausted:0,
  }));
  const monitor = createMonitoring({ list, metrics:async () => ({delivery}) }, {},
    { healthFor: (_,id) => id==='1' ? a : b }, () => true);
  const result = (await monitor.list('',0)).performance;
  assert.equal('delivery' in result,false);
  assert.equal('misses' in result.commentDelivery,false);
  assert.deepEqual(result.commentDelivery.late5m,{waiting:1,unchecked:1,unknown:3});
  assert.deepEqual(result.commentDelivery.late30m,{waiting:0,unchecked:1,unknown:3});
});

test('pending RPC time counts once, including cancellation, without treating rejected work as a dispatch', async () => {
  let now = 58_000;
  const h = new SessionHealth(900_000, () => now);
  const dispatch = () => {
    const gate = Promise.withResolvers();
    const task = h.rpc.track('messages.GetHistory', async run => { await gate.promise; return run(); }, async () => 1);
    return { gate, task };
  };
  const first = dispatch();
  now += 1000;
  const second = dispatch();
  now += 2000;
  first.gate.resolve();
  await first.task;
  assert.equal(h.rpc.hour().busyMs, 3000);
  assert.equal(h.rpc.hour().busyMs, 3000);
  now += 1000;
  second.gate.resolve();
  await second.task;
  now += 1000;
  const third = dispatch();
  now += 1000;
  third.gate.reject(new Error('paused'));
  await assert.rejects(third.task, /paused/);
  await h.rpc.track('updates.GetState', run => run(), async () => 1);
  h.rpc.cacheHit();
  now += 4000;
  const report = h.rpc.hour();
  assert.equal(report.windowMs, 10_000);
  assert.equal(report.busyMs, 5000);
  assert.equal(report.queuedRequests, 2);
  assert.equal(report.queueMs, 6000);
  assert.equal(report.requests, 3);
  assert.equal(report.cacheHits, 1);
  now = 60 * minute;
  assert.equal(h.rpc.hour().busyMs, 3000);
  now = 61 * minute;
  assert.equal(h.rpc.hour().busyMs, 0);
  assert.equal(h.rpc.hour().cacheHits, 0);
  assert.equal(h.rpc.hour().requests, 0);
  assert.equal(h.rpc.summary().cacheHits, 1);
});

test('a long continuous queue stays bounded to the observed window, even before its first dispatch', async () => {
  let now = 0;
  const h = new SessionHealth(900_000, () => now);
  h.discussionIndex(dialogs('a'), new Map(), false);
  const gate = Promise.withResolvers();
  const task = h.rpc.track('messages.GetHistory', async run => { await gate.promise; return run(); }, async () => 1);
  now = (25 * 60 - 30) * minute;
  h.rpc.cacheHit();
  now = 25 * 60 * minute;
  assert.equal(snapshot(h).queueBusyPercent, 100);
  gate.resolve();
  await task;
  assert.equal(snapshot(h).queueBusyPercent, 100);
  assert.equal(snapshot(h).queuedRequests, 1);
  now += minute;
  await h.rpc.track('updates.GetState', run => run(), async () => 1);
  assert.equal(snapshot(h).cacheHits, 1);
  now += 59 * minute;
  assert.equal(snapshot(h).queueBusyPercent, 0);
});

test('monitoring aggregates once per active connection across pages and preserves optional coverage on the gRPC wire', async () => {
  let now = 0;
  const a = new SessionHealth(900_000, () => now);
  a.discussionIndex(dialogs('a', 'b'), dialogs('a'), false);
  const gate = Promise.withResolvers();
  const task = a.rpc.track('messages.GetHistory', async run => { await gate.promise; return run(); }, async () => 1);
  now = 5000;
  const b = new SessionHealth(900_000, () => now);
  b.discussionIndex(dialogs('c'), new Map(), false);
  now = 6000;
  gate.resolve();
  await task;
  await b.rpc.track('messages.GetHistory', run => run(), async () => 1);
  a.rpc.cacheHit();
  now = 10_000;
  const rows = Array.from({ length: 52 }, (_, i) => ({
    accountName: i < 51 ? 'first' : 'second', userId: i < 51 ? '1' : '2',
    chatId: String(-1 - i), mode: 'all', pending: 0, exhausted: 0,
  }));
  const store = { list: async () => rows, metrics: async () => ({}) };
  const monitor = createMonitoring(store, {}, { healthFor: name => name === 'first' ? a : b }, () => true);
  const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
  const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto, { defaults: true })).spektr.v1;
  const method = TelegramSessions.service.ListMonitoring;
  const wire = async () => method.responseDeserialize(method.responseSerialize(await monitor.list('', 0)));
  assert.equal((await wire()).performance.discussionCoverage.requestsPerCheck, undefined);
  a.discussionCheck('a', 1, true);
  a.discussionCheck('b', 2, true);
  b.discussionCheck('c', 6, true);
  const result = await wire();
  assert.equal(result.sources.length, 50);
  const coverage = result.performance.discussionCoverage;
  assert.equal(coverage.total, 3);
  assert.equal(coverage.withoutCounters, 2);
  assert.equal(coverage.requestsPerCheck, 3);
  assert.equal(coverage.observedSeconds, 5);
  assert.equal(coverage.requests, 2);
  assert.equal(coverage.requests5m, 2);
  assert.equal(coverage.freshChecks5m, 3);
  assert.equal(coverage.sweepSeconds, undefined);
  assert.equal(coverage.capacity, undefined);
  assert.equal(coverage.unchecked210s, 0);
  assert.equal(coverage.averageQueueMs, 3000);
  assert.equal(coverage.queueBusyPercent, 40);
  assert.equal(coverage.cacheHits, 1);
  assert.equal((await monitor.list('', 50)).performance, undefined);
  assert.equal((await monitor.list('search', 0)).performance, undefined);
});

test('039 exact age thresholds preserve 038 inclusive fields and flag the 240 second warning before expiry', () => {
  let now = 0;
  const h = new SessionHealth(900_000, () => now);
  h.discussionIndex(dialogs(), new Map(), false);
  assert.equal(snapshot(h).oldestUncheckedSeconds, undefined);
  h.discussionIndex(dialogs('a', 'b'), new Map(), false);
  h.comments('b', 'unavailable');
  for (const seconds of [180, 210, 240, 300]) {
    now = seconds * 1000;
    const key = 'unchecked' + seconds + 's';
    assert.equal(snapshot(h)[key], 0);
    assert.equal(snapshot(h).oldestUncheckedSeconds, seconds);
    assert.equal(snapshot(h).atRisk, Number(seconds >= 240));
    assert.equal(h.workload().monitoredChannels, 1);
    if (seconds === 300) assert.equal(snapshot(h).unchecked5m, 1);
    now++;
    assert.equal(snapshot(h)[key], 1);
  }
  assert.equal(h.workload().overdue300s, 1);
  h.discussionCheck('a', 1, true);
  assert.equal(snapshot(h).atRisk, 0);
  h.discussionCheck('b', 1, true);
  assert.equal(snapshot(h).total, 2);
});

test('039 five minute rates separate actual starts from logical reads and expire at the second boundary', async () => {
  let now = 59_000;
  const h = new SessionHealth(900_000, () => now);
  h.discussionIndex(dialogs('a'), new Map(), false);
  h.discussionCheck('a', 3, true);
  await h.rpc.track('messages.GetHistory', run => run(), async () => 1);
  now += 1000;
  h.discussionCheck('a', 8, false);
  now += 298_000;
  const report = snapshot(h);
  assert.equal(report.checks5m, 2);
  assert.equal(report.freshChecks5m, 1);
  assert.equal(report.discussionRequests5m, 11);
  assert.equal(report.requests5m, 1);
  assert.equal(h.workload().requestsPerFreshCheck, 3);
  now += 1000;
  assert.equal(snapshot(h).requests5m, 0);
  assert.equal(snapshot(h).requests, 1);
  assert.equal(snapshot(h).checks5m, 1);
  assert.equal(snapshot(h).freshChecks5m, 0);
  assert.equal(snapshot(h).capacity, undefined);
  assert.equal(snapshot(h).sweepSeconds, undefined);
});

test('039 projected cycle accounts for free scheduler time, per-connection limits, active waits and missing samples', async () => {
  let now = 0;
  const h = new SessionHealth(900_000, () => now);
  const reserve = { activeAccounts: 10, globalGapMs: 300, schedulerSparePercent: 50, slowing: false };
  h.rpc.admission = () => reserve;
  h.rpc.pacing = () => ({ accountGapMs: 1000, recovering: false });
  h.discussionIndex(dialogs('a', 'b', 'c'), new Map(), false);
  now = 100_000;
  h.discussionCheck('a', 2, true);
  for (let i = 0; i < 4; i++) await h.rpc.track('messages.GetHistory', run => run(), async () => 1);
  now = 300_000;
  // 1000 global slots, 50% free, ten accounts. Two fresh starts plus
  // 50 free slots support 26 two-request checks over the next five minutes.
  assert.equal(snapshot(h).capacity, 26);
  assert.equal(snapshot(h).sweepSeconds, 35);
  assert.equal(snapshot(h).atRisk, 2);
  h.discussionCheck('b', 2, true);
  h.discussionCheck('c', 2, true);
  assert.equal(snapshot(h).atRisk, 0);
  reserve.globalGapMs = 600;
  reserve.slowing = true;
  reserve.schedulerSparePercent = 0;
  reserve.localQueueP90Ms = 5000;
  assert.equal(snapshot(h).capacity, 2);
  assert.equal(snapshot(h).sweepSeconds, 450);
  assert.equal(snapshot(h).atRisk, 2);
  assert.deepEqual(snapshot(h).risks, ['insufficient_capacity', 'queue', 'rpc_load', 'slowdown']);
  h.wait(60_000);
  assert.equal(snapshot(h).capacity, 0);
  assert.equal(snapshot(h).sweepSeconds, undefined);
  assert.ok(snapshot(h).risks.includes('telegram_wait'));
  h.wait(301_000);
  assert.equal(snapshot(h).atRisk, 3);
  const warming = new SessionHealth(900_000, () => now);
  warming.discussionIndex(dialogs('d'), new Map(), false);
  assert.equal(snapshot(h, warming).capacity, undefined);
  assert.equal(snapshot(h, warming).sweepSeconds, undefined);
});

test('039 fresh sent-and-detected samples stay distinct from all detections and remain optional on the wire', async () => {
  const latest = new Date(800_000);
  const totals = { measuredComments: 300, onTimeComments: 240, freshCount: 250, freshOnTime: 230,
    freshRanks: [350000, 401000, 530000], freshLatest: latest };
  const pool = { async query(sql) {
    if (sql.includes('AS "measuredComments"')) {
      assert.match(sql, /percentile_disc\(ARRAY\[0\.95,0\.99,1\]\)/);
      assert.ok(sql.includes("FILTER (WHERE sent_at >= greatest(now()-interval '1 hour',$1::timestamptz)) AS \"freshRanks\""));
      assert.match(sql, /first_detected_at BETWEEN now\(\)-interval '1 hour' AND now\(\)/);
      return { rows: [totals] };
    }
    return { rows: sql.includes('AS "overdueHolds"') ? [{ overdueHolds: 0, overdueReplies: 0 }] : [] };
  } };
  const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
  const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto, { defaults: true })).spektr.v1;
  const method = TelegramSessions.service.ListMonitoring;
  const monitor = createMonitoring({ list: async () => [], metrics: () => measureCollection(pool) }, {}, {}, () => true);
  const read = async () => method.responseDeserialize(method.responseSerialize(await monitor.list('', 0))).performance;
  const page = await read();
  assert.deepEqual([page.measuredComments, page.onTimeComments], [300, 240]);
  assert.deepEqual(page.freshComments, { count: 250, onTime: 230, p95Ms: 350000, p99Ms: 401000,
    maximumMs: 530000, sampledAt: latest.toISOString() });
  totals.freshCount = 0;
  assert.equal((await read()).freshComments == null, true);
});
