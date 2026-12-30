import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscussionDeadlines } from '../src/modules/matches/domain/discussion-deadlines.ts';
import { DiscussionForecast } from '../src/modules/matches/domain/discussion-forecast.ts';

test('040 multiple roots survive empty reads but expire at 168 hours and never follow a relink', t => {
  let now = 200000;
  t.mock.method(Date,'now',()=>now);
  const forecast = new DiscussionForecast();
  const check = (groupId, postId) => forecast.record({channelId:'c',groupId,checkedAt:now,
    roots:postId ? [{postId,rootId:postId+5,postDate:postId*10}] : []});
  check('g',1);
  check('g',1);
  assert.equal(forecast.multiple(['c']).size,0);
  check('g',2);
  check('g');
  assert.ok(forecast.multiple(['c']).has('c'));
  now = (168*3600+10)*1000;
  assert.equal(forecast.multiple(['c']).size,0);
  check('g',3);
  assert.ok(forecast.multiple(['c']).has('c'));
  check('new',4);
  assert.equal(forecast.multiple(['c']).size,0);
});

test('040 thread samples cannot retire the independent deadline for older posts', () => {
  let now = 1000000;
  const visits = new DiscussionDeadlines(() => now);
  const ids = new Map([['busy',1],['silent',2],['other',3]]);
  for (const id of ids.keys()) visits.observe(id,now,'g',8,42,true);
  const poll = visits.polls(ids, new Set(['busy','other']));
  now += 150000;
  visits.observe('busy',now,'g',8,60,false);
  assert.equal(poll.take(),undefined);
  now += 90000;
  assert.equal(poll.take(),'busy');
  visits.observe('silent',now,'g',8,65,true);
  assert.equal(poll.take(),'other');
  assert.equal(poll.take(),undefined);
  assert.equal(visits.after('busy','g',8),60);
  // A failed visit is retried on the next sweep, not every checkpoint.
  assert.equal(visits.polls(ids,new Set(['busy'])).take(),'busy');
  visits.observe('busy',now,'g',8,70,true);
  visits.observe('other',now,'g',8,80,true);
  assert.equal(visits.polls(ids).take(),undefined);
});

test('040 a busy group and an overdue full visit outrank speculative single-post reads', () => {
  let now = 1000000;
  const visits = new DiscussionDeadlines(() => now);
  const ids = ['other','busy','old'];
  for (const id of ids) visits.observe(id,now,'g',8,42,true);
  now += 1200000;
  visits.observe('old',now,'g',8,45,false);
  for (const id of ['other','busy']) visits.observe(id,now,'g',8,45,true);
  now += 180000;
  const result = visits.plan(ids,new Map(),new Set(),false,new Set(['busy']));
  assert.deepEqual(result.selected[0], {id:'old',thread:false});
  assert.equal(result.selected.find(row=>row.id==='busy').thread,false);
});

test('silent checks reserve dispatch time and separate the latest post from full history', () => {
  let now = 500000;
  const visits = new DiscussionDeadlines(() => now);
  const ids = ['quiet','active','probe'];
  const plan = () => visits.plan(ids,new Map([['probe',true]]),new Set());
  visits.observe('quiet', now-30000, 'g', 8, 32, true);
  for (const id of ids) visits.observe(id,now,'g',8,25,id !== 'quiet');
  assert.equal(visits.after('quiet','g',8),32);
  assert.equal(visits.after('quiet','other',8),0);
  assert.equal(visits.after('quiet','g',9),0);
  now += 174999;
  assert.equal(plan().selected.length,0);
  now++;
  assert.deepEqual(plan().selected,[
    {id:'quiet',thread:false},{id:'active',thread:true},{id:'probe',thread:false},
  ]);
  visits.retain(new Map([['active',true]]));
  assert.equal(visits.after('quiet','g',8),0);
  assert.equal(visits.after('active','g',8),25);
});

test('deadline tiers prioritize overdue silent channels and keep the overflow for another turn', () => {
  let now = 500000;
  const visits = new DiscussionDeadlines(() => now);
  const ages = [60,120,180,210,240];
  const ids = ages.map(String);
  for (const age of ages) visits.observe(String(age),now-1000*age,'g',9,100,true);
  const plan = visits.plan(ids,new Map(),new Set(['60','120','180']));
  assert.deepEqual(plan.selected.map(r=>r.id),ids.toReversed());
  const waiting = Array.from({length:48},(_,i)=>String(i));
  const next = () => visits.plan(waiting,new Map(),new Set());
  assert.equal(next().deferred,18);
  for (const {id} of next().selected) visits.observe(id,now,'g',9,100,true);
  assert.deepEqual(next().selected.map(r=>r.id),waiting.slice(30));
  assert.equal(visits.drain,false);
  now+=600001;
  assert.equal(visits.drain,true);
});
