import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscussionDeadlines } from '../src/modules/matches/domain/discussion-deadlines.ts';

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
