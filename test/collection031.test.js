import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { DiscussionCadence } from '../src/modules/matches/domain/discussion-cadence.ts';
import { BoundaryRegistry } from '../src/modules/matches/domain/boundary-registry.ts';
import { JoinCandidates } from '../src/modules/targets/domain/join-candidates.ts';

test('new head after a quiet period does not turn silence into measured processing time',()=>{
 const health=new SessionHealth(900000);
 health.timeline('a',100,false);
 health.timeline('a',10100,true);
 assert.equal(health.historyLag('a'),undefined);
 health.timelinePage('a',10090,true);
 assert.equal(health.historyLag('a'),10);
});

test('quiet discussion backs off, change bypasses wait, busy discussion stays hot',()=>{
 let now=1000;
 const cadence=new DiscussionCadence(()=>now);
 for(let i=0;i<5;i++) cadence.complete('a',0,'v');
 now+=600000;
 assert.ok(cadence.skip('a','v'));
 assert.equal(cadence.skip('a','w'),false);
 cadence.complete('b',85,'v');
 now+=16000;
 assert.equal(cadence.skip('b','v'),false);
});

test('expired boundary has a deadline even outside a normal pending page',async()=>{
 let now=100000;
 const reg=new BoundaryRegistry('reader',[],undefined,()=>now);
 await reg.scope('history:-10:0',1,5).defer('empty_page');
 assert.equal(reg.nextDelay(),300000);
 now+=310000;
 assert.equal(reg.due()[0].cursor,5);
});

test('critical global traffic allows only a healthy, light account on a bounded permit',()=>{
 const candidate=(name,groups)=>({accountName:name,groups,acceptsJoins:true,workload:{
   pressure:'critical',suspended:false,warming:false,queueMs:1000,stalled:0,fresh:0,delay:0}});
 const demand={pending:300,oldestSeconds:1500,secondsSinceAssignment:1200};
 const rows=[candidate('heavy',90),candidate('light',11)];
 const pick=(d)=>new JoinCandidates(rows,new Set(),d).plan;
 assert.equal(pick(demand).next,'light');
 assert.equal(pick({...demand,secondsSinceAssignment:1}).next,undefined);
 rows[1].workload.suspended=true;
 assert.equal(pick(demand).next,undefined);
});

test('bounded latency observations expire and use nearest rank',async()=>{
 const {LatencyWindow}=await import('../src/shared/latency-window.ts');
 let now=10000;
 const w=new LatencyWindow(100,()=>now);
 for(let i=0;i<=100;i++)w.add(i);
 const row=w.snapshot();
 assert.deepEqual([row.count,row.p50Ms,row.p90Ms,row.p95Ms,row.maximumMs],[100,50,90,95,100]);
 now+=3600001;
 assert.equal(w.snapshot(),undefined);
});

test('deadlines and live hints can preempt a busy sweep without starving quiet sources', async()=>{
 const {FreshCommentPlanner}=await import('../src/modules/matches/domain/fresh-comment-planner.ts');
 let now=0;
 const planner=new DiscussionCadence(()=>now);
 planner.complete('hot',85);
 planner.complete('quiet',0);
 assert.equal(planner.delay(),15000);
 now=16000;
 assert.deepEqual(planner.due(),['hot']);
 const changed=new Set(['push']);
 const next=new FreshCommentPlanner(planner).queue(new Set(['hot','push','quiet']),changed);
 assert.equal(next(),'push');
 assert.equal(next(),'hot');
 assert.equal(next(),undefined);
 now+=900000;
 assert.ok(planner.due().includes('quiet'));
});

test('a high volume of deadline reads cannot take every ordinary turn',async()=>{
 const {DiscussionRotation}=await import('../src/modules/matches/domain/discussion-rotation.ts');
 const ids=['-1','-2','-3','-4','-5','-6'];
 const r=new DiscussionRotation(ids,null,4,new Set(),new Set(),undefined,undefined,['-6','-5','-4']);
 assert.deepEqual(r.selected,['-6','-5','-1','-2']);
});

test('an empty bounded page is rechecked without acknowledging a newer head',async()=>{
  const {Api,utils}=await import('teleproto');
  const {readUnreadPage}=await import('../src/modules/matches/infrastructure/telegram/unread-pages.js');
  const entity=new Api.Channel({id:22n,accessHash:1n,megagroup:true});
  let now=0;
  const boundaries=new BoundaryRegistry('reader',[],undefined,()=>now);
  await boundaries.scope('history:'+utils.getPeerId(entity)+':0',100,15).defer('empty_page');
  now=300001;
  const received=[], positions=[];
  const options={snapshot:{startedAt:100,boundaries},request:f=>f(),check(){},
    advance:async(_,cursor,previous)=>positions.push([cursor,previous]),
    processMessage:async m=>received.push(m.id),
    client:{getMessages:async(_,q)=>{
      assert.equal(q.minId,15);
      assert.ok(q.reverse);
      return q.maxId ? [] : [16,18,20].map(id=>new Api.Message({id,date:100,peerId:utils.getPeer(entity)}));
    }}};
  const chat={entity,joinedAt:100,cursor:15,top:18};
  await assert.rejects(readUnreadPage(chat,{...options,processMessage:async()=>{throw Error('write');}}));
  assert.equal(boundaries.due().length,1);
  assert.deepEqual(positions,[]);
  await readUnreadPage(chat,options);
  assert.deepEqual(received,[16,18]);
  assert.deepEqual(positions,[[18,15]]);
  assert.equal(boundaries.due().length,0);
});

test('invisible holds cannot be discarded and a confirmed stale timeline is retired without moving cursors',async()=>{
  const {boundaryRecovery}=await import('../src/modules/matches/infrastructure/telegram/boundary-recovery.ts');
  const cursors=new Map([['-1:0',120],['-2:0',99],['-3:0',95]]);
  const boundaries=new BoundaryRegistry('r',['-1','-2','-3'].map(id=>({
    source:'history:'+id+':0',cursor:95,start:100,reason:'empty_page',attempt:1,retryAt:123,upper:0})));
  const plan=await boundaryRecovery({boundaries,cursors},{readable:new Set(['-1','-3']),tops:new Map([['-1',120],['-3',150]])});
  assert.deepEqual([...plan.history],['-3']);
  assert.deepEqual(boundaries.due().map(h=>h.source),['history:-2:0','history:-3:0']);
  assert.deepEqual([...cursors.values()],[120,99,95]);
});

test('a shareable join lookup keeps its real workload even without a second subscriber',async()=>{
  const {PendingReads}=await import('../src/telegram/pending-reads.ts');
  const reads=new PendingReads(()=>assert.fail('unexpected subscriber'));
  const result=await reads.read('username',async(run,signal,method,check,priority)=>{
    check();
    assert.equal(priority(),'join');
    return run(signal);
  },'contacts.ResolveUsername',async()=>true,undefined,{check(){},priority:'join'});
  assert.equal(result,true);
});
