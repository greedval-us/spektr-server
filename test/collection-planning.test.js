import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestOrder } from '../src/telegram/request-priority.ts';
import { DiscussionProgress } from '../src/modules/matches/domain/discussion-progress.ts';
import { JoinCandidates } from '../src/modules/targets/domain/join-candidates.ts';

test('steady contention reserves slots for fresh, regular, recovery and retry work',()=>{
  const order = new RequestOrder(true);
  const counts={live:0,background:0,recovery:0,retry:0};
  const waiting = new Set(Object.keys(counts).map(priority=>({priority,probe:false})));
  for(let i=0;i<100;i++){
    const item=order.take(waiting,()=>true);
    counts[item.priority]++;
    waiting.add(item);
  }
  assert.deepEqual(counts,{live:42,background:33,recovery:12,retry:13});
});

test('actual progress distinguishes a stalled cursor from a pending rotation',()=>{
  let now=100000;
  const p=new DiscussionProgress(()=>now);
  p.history('a','g',1,10,true);
  p.recent('a','g',200,110);
  now+=10000;
  p.history('a','g',50,40,true);
  p.recent('a','g',220,120);
  assert.equal(p.report('a').etaSeconds,40);
  now+=901000;
  assert.equal(p.report('a').stalled,true);
  p.history('a','g',220,120,false);
  assert.equal(p.report('a').stalled,false);
});

const candidate = (accountName,groups,extra={})=>({accountName,groups,acceptsJoins:true,atCapacity:false,
  restricted:false,paced:false,waiting:0,...extra});
test('joining cooldown reserves a share for the lighter account without blocking approval or old work',()=>{
  const accounts=[candidate('full',85),candidate('new',2,{paced:true})];
  const q = new JoinCandidates(accounts,new Set(),{pending:15,oldestSeconds:1});
  assert.equal(q.assign({id:'1',account:null,status:'pending'}),null);
  assert.equal(q.assign({id:'2',account:'full',status:'joining'}).accountName,'full');
  assert.equal(q.assign({id:'3',account:'new',status:'awaiting_approval'}).accountName,'new');
  const overdue=new JoinCandidates(accounts,new Set(),{pending:1,oldestSeconds:9000});
  assert.equal(overdue.assign({id:'1',account:null,status:'pending'}).accountName,'full');
});
test('load is recalculated when a new account synchronizes, without moving active joins',()=>{
  const rows=[candidate('a',81),candidate('b',40),candidate('c',0)];
  const q=new JoinCandidates(rows,new Set(),{pending:60,oldestSeconds:0});
  assert.equal(q.assign({id:'1',account:null,status:'pending'}).accountName,'c');
  assert.equal(q.assign({id:'2',account:'a',status:'joining'}).accountName,'a');
  assert.equal(new JoinCandidates(rows,new Set(['c'])).assign({id:'1',account:null,status:'pending'}).accountName,'b');
});

test('quiet checks back off, but a change or deadline reopens the source immediately',async()=>{
  const { DiscussionCadence }=await import('../src/modules/matches/domain/discussion-cadence.ts');
  let now=10000;
  const c=new DiscussionCadence(()=>now);
  c.complete('a',0,'1');
  assert.equal(c.skip('a','1'),true);
  assert.equal(c.skip('a','2'),false);
  c.complete('a',0,'2');
  now+=901000;
  assert.equal(c.skip('a','2'),false);
  c.complete('a',100,'2');
  now+=16000;
  assert.equal(c.skip('a','2'),false);
  c.complete('a',0,'2');
  c.invalidate('a');
  assert.equal(c.skip('a','2'),false);
});

function unevenPool() {
  return [100, 100, 100, 100, 20, 20, 20, 20].map((groups, index) =>
    candidate('reader-' + index, groups, { due: 0 }));
}

test('a synchronizing account is excluded, and a large import is shared without overbooking',()=>{
  const rows = unevenPool();
  const demand = { pending: 200, oldestSeconds: 0 };
  const q=new JoinCandidates(rows,new Set(),demand);
  const shares=[...q.plan.allocations.values()];
  assert.equal(shares.reduce((sum,a)=>sum+a.planned,0),demand.pending);
  assert.equal(q.plan.allocations.get('reader-0').planned,0);
  rows.push(candidate('new',0));
  const after=new JoinCandidates(rows,new Set(),demand);
  assert.equal(after.plan.allocations.get('new').planned,56);
  assert.equal(after.plan.next,'new');
  assert.equal(new JoinCandidates(rows,new Set(['new']),demand).plan.allocations.has('new'),false);
  rows.at(-1).workload={discussions:1,requests:20,messages:10,delay:0,suspended:true};
  assert.notEqual(new JoinCandidates(rows,new Set(),demand).plan.next,'new');
});

test('load uses rolling checks, activity and the current wait, not the age of a connection', async()=>{
  const {SessionHealth}=await import('../src/modules/sessions/domain/session-health.ts');
  let now=100000;
  const h=new SessionHealth(900000,()=>now);
  h.processed(true);
  assert.equal(h.workload().messages,1);
  h.wait(1000);
  assert.equal(h.workload().suspended,true);
  now+=86400000;
  h.request();
  h.progress();
  assert.equal(h.workload().messages,0);
  assert.equal(h.workload().suspended,false);
});

test('an unlimited stream cannot erase the newcomer advantage by filling every quota',()=>{
  const rows=[candidate('old',85),candidate('new',1,{paced:true})];
  const q=new JoinCandidates(rows,new Set(),{pending:10000,oldestSeconds:1});
  assert.equal(q.canAssignPending,false);
});

test('a hot range shortens the next successful scan deadline and clears on recovery',async()=>{
  let now=100000;
  const p=new DiscussionProgress(()=>now);
  p.history('a','g',1,10,true);
  p.recent('a','g',200,110);
  assert.equal(p.nextCheckMs(),15000);
  now+=15000;
  assert.equal(p.due('a'),true);
  p.history('a','g',200,110,false);
  assert.equal(p.nextCheckMs(),undefined);
});

test('session diagnostics show the busiest recovery and share of the base RPC budget',async()=>{
  const { sessionStatus }=await import('../src/runtime/session-status.ts');
  const {SessionHealth}=await import('../src/modules/sessions/domain/session-health.ts');
  let now=100000;
  const h=new SessionHealth(900000,()=>now);
  h.discussions.history('a','g',1,10,true);
  h.discussions.recent('a','g',200,110,8);
  now+=10000;
  h.discussions.history('a','g',50,40,true);
  h.discussions.recent('a','g',220,120,2);
  assert.equal(h.summary(true).commentEtaSeconds,40);
  assert.equal(h.summary(true).freshCommentSeconds,2);
  const status=sessionStatus({supervisor:{status:()=>({})},monitor:{healthFor:()=>h},
    hasRules:()=>true,membershipState:()=> 'ready'});
  h.rpc.summary=()=>({hour:5855});
  const page=status.page([{accountName:'a',userId:'1',connected:true},{accountName:'b',userId:'2',connected:true}]);
  assert.equal(page[0].schedulerUsagePercent,98);
});

test('a large import respects the 75-minute interval and adapts to new accounts', () => {
  for (const extra of [0, 3]) {
    const rows = unevenPool();
    const initialCount = rows.length;
    const pending = 200;
    const initialGroups = rows.reduce((sum, row) => sum + row.groups, 0);
    let time = 0, last = 0;
    for (let remaining = pending; remaining > 0;) {
      if (remaining === 160 && rows.length === initialCount) {
        for (let i = 0; i < extra; i++) rows.push(candidate('new-'+i,0,{due:0}));
      }
      const online = rows.map(row => ({ ...row, paced: row.due > time }));
      const q = new JoinCandidates(online, new Set(), { pending: remaining, oldestSeconds: time - last });
      const work = q.assign({ id:String(remaining), account:null, status:'pending' });
      if (!work) {
        const wake = Math.min(...rows.map(row => row.due).filter(t => t > time));
        assert.ok(Number.isFinite(wake), 'queue stalled');
        time = wake;
        continue;
      }
      const next = rows.find(row => row.accountName === work.accountName);
      assert.ok(next.due <= time);
      next.due = time + 4500;
      next.groups++;
      remaining--;
      last = time;
      time += 10;
    }
    assert.equal(rows.length, initialCount + extra);
    assert.equal(rows.reduce((sum,r) => sum + r.groups,0),initialGroups + pending);
    assert.ok(rows.slice(0, 4).every(row => row.groups === 100));
    const light = rows.slice(4).map(r => r.groups);
    assert.ok(Math.max(...light) - Math.min(...light) <= 5);
    assert.ok(time < 90 * 3600);
  }
});
