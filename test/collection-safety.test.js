import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiscussionProgress } from '../src/modules/matches/domain/discussion-progress.ts';
import { RpcActivity } from '../src/modules/sessions/domain/rpc-activity.ts';
import { createLogger } from '../src/shared/logger.ts';

test('diagnostics keep unresolved boundaries separate from historical lag', () => {
  const p = new DiscussionProgress(()=>100000);
  p.history('a','g',22,5,true);
  p.recent('a','g',3000,90,10);
  p.blocked('a','g',22,'empty',700000);
  const r = p.report('a');
  assert.equal(r.boundaryReason,'empty');
  assert.equal(r.freshLagSeconds,10);
  assert.equal(r.lagSeconds,undefined);
  assert.equal(p.summary().commentLagSeconds,undefined);
  assert.equal(p.allowance('a'),0);
  p.history('a','g',30,50,true);
  assert.equal(p.report('a').boundaryReason,undefined);
});

test('recovery RPCs are visible separately and boundary diagnostics stay private', async () => {
  const rpc = new RpcActivity();
  await rpc.track('messages.GetHistory', run=>run(), async()=>{},()=> 'recovery');
  assert.equal(rpc.summary().usage.recovery,1);
  assert.equal(rpc.summary().usage.background,0);
  const lines=[];
  const log=createLogger({warn:s=>lines.push(s)});
  log('telegram.discussion.seek.unresolved',{accountName:'worker',reason:'empty',attempt:2,text:'secret'});
  log('telegram.discussion.seek.unresolved',{accountName:'bad\nsecret',reason:'secret',attempt:'secret'});
  assert.match(lines[0],/worker.*empty.*2/);
  assert.doesNotMatch(lines.join(''),/secret/);
});

test('a saved zero with an empty page rechecks the inclusive start',async()=>{
  const {Api}=await import('teleproto');
  const {readUnreadPage}=await import('../src/modules/matches/infrastructure/telegram/unread-pages.js');
  const entity=new Api.Channel({id:22n,accessHash:1n,megagroup:true});
  const rows=[];
  const expected=new Api.Message({id:200,date:100,peerId:new Api.PeerChannel({channelId:22n})});
  const previous=new Api.Message({...expected,id:198,date:99});
  await readUnreadPage({entity,joinedAt:1,cursor:0,top:200},{snapshot:{startedAt:100},request:f=>f(),check(){},
    advance:async()=>{},processMessage:async m=>rows.push(m.id),
    client:{getMessages:async(p,o)=>o.offsetDate?[previous]:o.minId===198?[expected]:[]}});
  assert.deepEqual(rows,[200]);
});

test('boundary retries persist, expire and are isolated by source, window and cursor',async()=>{
  const {BoundaryRegistry}=await import('../src/modules/matches/domain/boundary-registry.ts');
  let now=1000;
  const db=new Map();
  const store={put:async row=>db.set(row.source,row), clear:async key=>db.delete(key)};
  const open=(start=90,id=2)=>new BoundaryRegistry('reader',[...db.values()],store,()=>now).scope('d:1:1:0',start,id);
  for(const minutes of [5,15,60,60]){
    const b=open();
    assert.equal(b.paused,undefined);
    await b.defer('empty');
    assert.equal(open().paused.retryAt,now+minutes*60000);
    assert.equal(open(91).paused,undefined);
    assert.equal(open(90,3).paused,undefined);
    now+=minutes*60000;
  }
  await open().resolve();
  assert.equal(db.size,0);
});

test('eight workloads share a saturated dispatcher while unused slots stay available',async()=>{
  const {RequestOrder}=await import('../src/telegram/request-priority.ts');
  const order=new RequestOrder(true);
  const counts={fresh:0,join:0,live:0,messages:0,background:0,recovery:0,retry:0,maintenance:0};
  const waiting=new Set(Object.keys(counts).map(priority=>({priority,probe:false})));
  for(let i=0;i<100;i++){
    const task=order.take(waiting,()=>true);
    counts[task.priority]++;
    waiting.add(task);
  }
  assert.deepEqual(counts,{fresh:30,join:2,live:10,messages:25,background:8,recovery:12,retry:8,maintenance:5});
});

test('a silent discussion backs off for at most thirty minutes',async()=>{
  const {DiscussionCadence}=await import('../src/modules/matches/domain/discussion-cadence.ts');
  let now=10000;
  const cadence=new DiscussionCadence(()=>now);
  for(let i=0;i<5;i++) cadence.complete('a',0,'v');
  now+=1800000-1;
  assert.equal(cadence.skip('a','v'),true);
  now++;
  assert.equal(cadence.skip('a','v'),false);
});

test('exhausted references stay visible without hiding current collection or bypassing protection',async()=>{
  const {replyDisposition}=await import('../src/modules/matches/domain/reply-disposition.ts');
  for(const reason of ['root_restricted','access','paused']) assert.equal(replyDisposition(reason),'blocked');
  assert.equal(replyDisposition('root_missing'),'missing');
  assert.equal(replyDisposition('request_failed'),'transient');
  assert.equal(replyDisposition('new_unknown'),'review');
});

test('monitor separates exhausted references from a failed live reader',async()=>{
  const {createMonitoring}=await import('../src/modules/monitoring/service.ts');
  const row={accountName:'reader',userId:'1',chatId:'-1',mode:'all',exhausted:1,pending:0};
  const health={reading:()=> 'current',commentsState:()=> 'current',checkedAt:()=>''};
  const page=await createMonitoring({list:async()=>[row]}, {},{healthFor:()=>health},()=>true).list('',0);
  assert.equal(page.errors,0);
  assert.equal(page.incomplete,1);
  assert.equal(page.sources[0].collectionState,'review');
});

test('critical load blocks new work even after two hours while approvals continue', async()=>{
  const {JoinCandidates}=await import('../src/modules/targets/domain/join-candidates.ts');
  const row={accountName:'a',acceptsJoins:true,workload:{pressure:'critical',suspended:false}};
  const plan=new JoinCandidates([row],new Set(),{pending:100,oldestSeconds:10000});
  assert.equal(plan.assign({id:'1',status:'pending',account:null}),null);
  assert.equal(plan.assign({id:'2',status:'awaiting_approval',account:'a'}).accountName,'a');
  assert.equal(plan.plan.allocations.get('a').reason,'capacity');
  assert.equal(new JoinCandidates([{...row,acceptsJoins:false}]).canAssignPending,false);
});

test('sliding capacity measures actual starts with hysteresis and recovers after idle',async()=>{
  const {CapacityWindow}=await import('../src/telegram/capacity-window.ts');
  const capacity=new CapacityWindow(300);
  for(let i=0;i<198;i++) capacity.started(i*300);
  assert.equal(capacity.level(60000),'critical');
  assert.equal(capacity.level(64000),'critical');
  assert.equal(capacity.level(72000),'high');
  assert.equal(capacity.level(180000),'normal');
});

test('a fully inspected pre-join page ending at the confirmed anchor makes progress',async()=>{
  const {Api}=await import('teleproto');
  const {readUnreadPage}=await import('../src/modules/matches/infrastructure/telegram/unread-pages.js');
  const entity=new Api.Channel({id:22n,accessHash:1n,megagroup:true});
  const old=Array.from({length:100},(_,i)=>new Api.Message({id:100+i,date:99,peerId:new Api.PeerChannel({channelId:22n})}));
  const saved=[];
  await readUnreadPage({entity,joinedAt:100,cursor:99,top:200},{snapshot:{startedAt:100},request:f=>f(),check(){},
    advance:async(_,cursor)=>saved.push(cursor),processMessage:async()=>assert.fail('old message'),
    client:{getMessages:async(p,o)=>o.offsetDate?[old.at(-1)]:old}});
  assert.deepEqual(saved,[199]);
});

test('short bursts in other classes cannot take every scheduled retry',async()=>{
  const {RequestOrder}=await import('../src/telegram/request-priority.ts');
  const order=new RequestOrder(true);
  const queue=new Set(['live','retry'].map(priority=>({priority,probe:false})));
  let retries=0;
  for(let i=0;i<10000;i++){
    if([5,15].includes(i%20)) queue.add({priority:'messages',probe:false});
    const task=order.take(queue,()=>true);
    if(task.priority==='retry') retries++;
    if(task.priority!=='messages') queue.add(task);
  }
  assert.ok(retries>=500);
});

test('old samples expire and a successful empty check releases the admission penalty',()=>{
  let now=1000000;
  const p=new DiscussionProgress(()=>now);
  p.history('a','g',10,200,false,200);
  assert.equal(p.summary().freshCommentSeconds,800);
  p.history('a','g',10,0,false);
  assert.equal(p.summary().freshCommentSeconds,undefined);
  p.recent('a','g',300,800,200);
  now+=301000;
  assert.equal(p.summary().freshCommentSeconds,undefined);
  assert.equal(p.report('a').freshLagSeconds,undefined);
});

test('an ordinary history hold allows fresh messages without moving its cursor',async()=>{
  const {Api,utils}=await import('teleproto');
  const {BoundaryRegistry}=await import('../src/modules/matches/domain/boundary-registry.ts');
  const {readUnreadPage}=await import('../src/modules/matches/infrastructure/telegram/unread-pages.js');
  const entity=new Api.Channel({id:22n,accessHash:1n,megagroup:true});
  const boundaries=new BoundaryRegistry('reader');
  await boundaries.scope('history:'+utils.getPeerId(entity)+':0',100,15).defer('stale_page');
  const received=[];
  await readUnreadPage({entity,joinedAt:100,cursor:15,top:900},{snapshot:{startedAt:100,boundaries},
    request:f=>f(),check(){},advance:async()=>assert.fail('jump'),processMessage:async m=>received.push(m.id),
    client:{getMessages:async(_,q)=>{
      assert.ok(!q.reverse);
      return [new Api.Message({id:900,date:101,peerId:utils.getPeer(entity)})];
    }}});
  assert.deepEqual(received,[900]);
});

test('a known discussion update runs before the ordinary backlog and deferred queue',async()=>{
  const {Api,utils}=await import('teleproto');
  const {readInRounds}=await import('../src/modules/matches/infrastructure/telegram/history-rounds.ts');
  const {DiscussionRotation}=await import('../src/modules/matches/domain/discussion-rotation.ts');
  const chat={entity:new Api.Channel({id:12n}),cursor:1,top:102};
  const hot={entity:new Api.Channel({id:22n}),discussion:true};
  const id=utils.getPeerId(hot.entity);
  const rotation=new DiscussionRotation([id],null,16,new Set(),new Set([id]));
  const log=[];
  await readInRounds({pending:[chat],discussions:new Map([[id,hot]])},{priority:new Set(),rotation,after:null,
    visitors:[],available:()=>true,availableHistory:()=>true,check(){},async savePosition(){},async saveHistory(){},
    async replay(){log.push('retry');},async readPage(task){log.push(task.discussion?'hot':'backlog');return [];}});
  assert.deepEqual(log,['hot','retry','backlog']);
});

test('sparse ID probes converge across sweeps when the date lookup never succeeds',async()=>{
  const {BoundaryRegistry}=await import('../src/modules/matches/domain/boundary-registry.ts');
  const {readUnreadPage}=await import('../src/modules/matches/infrastructure/telegram/unread-pages.js');
  const {Api,utils}=await import('teleproto');
  const entity=new Api.Channel({id:22n,accessHash:1n,megagroup:true});
  const msg=id=>new Api.Message({id,date:id<=202?99:100,peerId:utils.getPeer(entity)});
  let clock=1,cursor=99;
  const db=new Map(),delivered=[];
  for(let pass=0;pass<8 && cursor<=202;pass++){
    const boundaries=new BoundaryRegistry('reader',[...db.values()],{put:async r=>db.set(r.source,r),clear:async id=>db.delete(id)},()=>clock);
    const chat={entity,joinedAt:100,cursor,top:40000};
    await readUnreadPage(chat,{snapshot:{startedAt:100,boundaries},advance:async(_,next)=>{cursor=next;},
      request:f=>f(),check(){},processMessage:async m=>delivered.push(m.id),client:{getMessages:async(_,q)=>{
        if(q.offsetDate)return [];
        if(q.offsetId)return [msg(q.offsetId-1)];
        if(!q.reverse)return [msg(40000)];
        return Array.from({length:100},(_,i)=>msg(q.minId+1+i));
      }}});
    clock+=3600001;
  }
  assert.ok(cursor>202);
  assert.ok(delivered.includes(203));
  assert.ok(delivered.every(id=>id>=203));
});

test('a manual retry cannot schedule markers after the live reader loses access', async () => {
  const { createMonitoring } = await import('../src/modules/monitoring/service.ts');
  const command = { accountName:'reader', userId:'1', chatId:'-1', revision:'0', action:'retry' };
  const changes = [];
  let reading = 'protected';
  const monitor = createMonitoring({ change: async row => changes.push(row) }, {}, {
    healthFor:()=>({ reading:()=>reading }), requestCheck:()=>true,
  },()=>true);
  for (reading of ['protected','unavailable','visitor']) {
    await assert.rejects(monitor.control(command), { code:'FAILED_PRECONDITION' });
  }
  assert.deepEqual(changes,[]);
  reading = 'current';
  await monitor.control(command);
  assert.deepEqual(changes,[command]);
});
