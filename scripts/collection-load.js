// Offline deterministic load run. Actual readers, rotation, message verification,
// workload selection and pacing policy. Only Telegram I/O, waits and storage are simulated.
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { createUnreadHistory } from '../src/modules/matches/infrastructure/telegram/unread-history.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { RequestOrder } from '../src/telegram/request-priority.ts';
import { CapacityWindow } from '../src/telegram/capacity-window.ts';
import { GlobalPace } from '../src/telegram/global-pace.ts';
import { AccountPace } from '../src/telegram/account-pace.ts';
import { telegramRequestSchedule as schedule, unreadSchedule } from '../src/config/telegram.js';

const stream = process.argv.includes('--stream');
const withHeads = process.argv.includes('--dialog-heads');
const silent = process.argv.includes('--no-hints');
const upgrade = process.argv.includes('--from-037');
const interrupt = process.argv.includes('--interrupt');
const burst = process.argv.includes('--burst');
const outage = Number(process.argv.find(arg => arg.startsWith('--outage='))?.split('=')[1] ?? 0);
assert.ok(outage === 0 || (stream && [30,360,1440].includes(outage)));
assert.ok(!upgrade || outage);
assert.ok(!interrupt || outage);
assert.ok(!burst || stream);

class Clock {
  arrivals = [];
  now = 0;
  requests = 0;
  last = -Infinity;
  pace = new GlobalPace(schedule.globalGapMs,true);
  capacity = new CapacityWindow(schedule.globalGapMs);
  queue = new Set();
  order = new RequestOrder(true, () => this.now, 10 * 60_000);
  accounts = new Map();
  ready = new Map();

  submit(account, priority, run) {
    if (!this.accounts.has(account)) this.accounts.set(account,new AccountPace(schedule.accountGapMs));
    const item = { ...Promise.withResolvers(), account, priority, run, probe:false,
      ready: Math.max(this.ready.get(account) ?? 0, this.accounts.get(account).readyAt) };
    this.queue.add(item);
    if (this.queue.size === 1) setImmediate(()=>this.tick());
    return item.promise;
  }

  tick() {
    this.now = Math.max(this.now,this.pace.nextAt(this.now),Math.min(...Array.from(this.queue,t=>t.ready)));
    while (this.arrivals.length && this.arrivals.at(-1).at <= this.now) this.arrivals.pop().deliver();
    const job = this.order.take(this.queue,t=>t.ready <= this.now);
    assert.ok(this.now - this.last >= schedule.globalGapMs);
    assert.ok(this.now >= (this.ready.get(job.account) ?? 0));
    const accountPace = this.accounts.get(job.account);
    assert.ok(this.now >= accountPace.readyAt);
    accountPace.started(this.now);
    this.last = this.now;
    this.pace.started(this.now);
    this.capacity.started(this.now);
    this.ready.set(job.account,this.now+schedule.accountGapMs);
    this.requests++;
    Promise.resolve().then(job.run).then(job.resolve,job.reject);
    if (this.queue.size) setImmediate(()=>this.tick());
  }
}

function source(index, discussion = index % 2 === 0, stride = 2) {
  const entity = new Api.Channel({ id:BigInt(1000+index),date:1,accessHash:1n,
    broadcast:discussion,hasLink:discussion,megagroup:!discussion });
  const group = discussion ? new Api.Channel({id:BigInt(100000+index),date:1,accessHash:2n,megagroup:true,left:true,hasLink:true}) : entity;
  const peerId=utils.getPeer(group), fromId=utils.getPeer(entity);
  const root = new Api.Message({peerId,fromId,id:5,date:1,message:'root',
    fwdFrom:new Api.MessageFwdHeader({date:1,fromId,channelPost:9,savedFromPeer:fromId,savedFromMsgId:9})});
  const count = index%31===0 ? 640 : 8+index%17;
  const state={cursor:99,startedAt:100,offsetId:0};
  return { entity,group,discussion,root,count,state,peerId, idAt: i => 100 + i * stride };
}

function reader(account,sources,clock,stats) {
  const byId = new Map(), cursors=new Map(), expected=new Map(), written=new Map();
  const chats=sources.map(s=>s.entity);
  let lastDiscussionId=null, lastHistoryChat=null, interrupted=false;
  const fresh=new Map(), regular=new Set();
  let wave=0;
  const updates=createDiscussionUpdates();
  const changedDiscussions=updates.changed;
  const active=sources.find(s=>s.discussion && s.count===640) ?? sources.find(s=>s.discussion);
  const issue = (s,first) => {
    const id=utils.getPeerId(s.group);
    for(let i=first;i<s.count;i++) {
      const key=id+':'+s.idAt(i);
      expected.set(key,clock.now);
      if (first && i===s.count-1) {
        if (s.discussion) fresh.set(key,s===active);
        else regular.add(key);
      }
    }
  };
  for (const s of sources) {
    byId.set(utils.getPeerId(s.entity),s);
    byId.set(utils.getPeerId(s.group),s);
    cursors.set(utils.getPeerId(s.entity)+':0',s.discussion ? 9 : 99);
    if (!stream) issue(s,0);
    else {
      // Start at a stored checkpoint. Publish one burst per source over
      // thirty minutes, independently of reader speed and request ordering.
      const backlog = outage ? (s.count === 640 ? 640 : outage >= 360 ? s.count : Math.ceil(s.count/4)) : 0;
      s.count=1+backlog;
      s.before=s.count;
      for(let j=1;j<s.count;j++) {
        expected.set(utils.getPeerId(s.group)+':'+s.idAt(j),-outage*60000);
        if (s.discussion) stats.oldComments++;
      }
      if (s.discussion) s.state.cursor=100;
      else cursors.set(utils.getPeerId(s.entity)+':0',100);
      const i=Number(s.entity.id)-1000;
      const at = burst ? 0 : (i * 977 % 1800) * 1000;
      clock.arrivals.push({at,deliver(){
        s.count += 1 + i%7;
        const hinted=!silent && i%2===0;
        if(s.discussion && hinted) changedDiscussions.add(utils.getPeerId(s.entity));
        s.arrivedAt=Date.now();
        for(let j=s.before;j<s.count;j++) {
          const key=utils.getPeerId(s.group)+':'+s.idAt(j);
          expected.set(key,at);
          if (s.discussion) {
            fresh.set(key,hinted);
          } else regular.add(key);
        }
      }});
    }
  }
  const client={
    withDispatchCheck(check,fn,kind) {
      return clock.submit(account,kind,()=>{check();return fn();});
    },
    async invoke(rpc) {
      if (rpc instanceof Api.messages.GetDialogs) {
        const dialogs=sources.map(s=>new Api.Dialog({peer:utils.getPeer(s.entity),
          topMessage:s.discussion?9:s.idAt(s.count-1),readInboxMaxId:0,unreadCount:0}));
        const messages=stream && withHeads ? sources.filter(s=>s.discussion).map(s=>new Api.Message({
          id:9, peerId:utils.getPeer(s.entity), date:1, post:true, message:'post',
          replies:new Api.MessageReplies({comments:true, channelId:s.group.id, replies:s.count, maxId:s.idAt(s.count-1)}),
        })) : [];
        return new Api.messages.Dialogs({chats,dialogs,messages,users:[]});
      }
      if (rpc instanceof Api.messages.GetDiscussionMessage) {
        const {entity,group,root}=byId.get(utils.getPeerId(rpc.peer));
        assert.equal(rpc.msgId,9);
        return new Api.messages.DiscussionMessage({messages:[root],chats:[entity,group],users:[],unreadCount:0});
      }
      assert.ok(rpc instanceof Api.channels.GetFullChannel);
      const {entity,group}=byId.get(utils.getPeerId(rpc.channel));
      return {fullChat:{id:entity.id,linkedChatId:group.id},chats:[entity,group]};
    },
    async getMessages(peer,q) {
      const s=byId.get(utils.getPeerId(peer));
      if(q.replyTo) {
        assert.equal(utils.getPeerId(peer),utils.getPeerId(s.entity));
        assert.equal(q.replyTo,9);
      }
      if(q.ids) {assert.deepEqual(q.ids,[5]);return [s.root];}
      const rows=[];
      for(let i=q.reverse?0:s.count-1; i>=0 && i<s.count && rows.length<q.limit; i+=q.reverse?1:-1) {
        const id=s.idAt(i);
        if(id<=q.minId || id>=q.maxId || id>=q.offsetId) continue;
        const date=stream && i>=s.before ? Math.floor(s.arrivedAt/1000) :
          stream && outage && i ? 300+Math.floor((outage*60-1)*(i-1)/Math.max(1,s.before-2)) : 100+Math.floor(i/4);
        rows.push(new Api.Message({peerId:s.peerId,id,date,message:String(id),
          ...(s.discussion && {replyTo:new Api.MessageReplyHeader({replyToMsgId:5})})}));
      }
      return rows;
    },
  };
  const historyStore={
    async snapshot(){return {startedAt:100,lastDiscussionId,lastHistoryChat,cursors:new Map(cursors),visitors:[]};},
    async saveDiscussionPosition(_,id){lastDiscussionId=id;},
    async saveHistoryPosition(_,id){lastHistoryChat=id;},
    async advance(_,id,topic,cursor,previous){
      assert.equal(cursors.get(id+':'+topic),previous);
      cursors.set(id+':'+topic,cursor);
    }
  };
  const hints=new Map();
  const emptyActivity={checks:0,requests:0,comments:0,empty:0};
  if (outage && !upgrade) for (const s of sources.filter(s=>s.discussion)) {
    const channelId=utils.getPeerId(s.entity);
    hints.set(channelId,{channelId,groupId:utils.getPeerId(s.group),cursor:100,checkedAt:300000,nextAt:540000,
      comments:0,requests:2,roots:[],day:emptyActivity,week:emptyActivity,hours:Array(24).fill(0)});
  }
  const discussionStore={
    async loadHints(){return structuredClone(hints);},
    async previousGroups(){
      return new Map(upgrade ? sources.filter(s=>s.discussion && s.state.cursor>0)
        .map(s=>[utils.getPeerId(s.entity),utils.getPeerId(s.group)]) : []);
    },
    async saveHints(_, rows){
      for (const row of rows) hints.set(row.channelId,{roots:[],...row,day:emptyActivity,week:emptyActivity,hours:Array(24).fill(0)});
    },
    async open(key){return structuredClone(byId.get(key.groupId).state);},
    async advance({groupId,cursor},previous){
      const s=byId.get(groupId);
      assert.equal(s.state.cursor,previous);
      s.state.cursor=cursor;
    },
    async saveRecent(key,range,previous){
      const s=byId.get(key.groupId);
      assert.deepEqual(s.state.recent??null,previous);
      s.state.recent=structuredClone(range);
    }
  };
  let health;
  const scan=()=>{
    health=new SessionHealth(900000);
    health.rpc.pressure=()=>clock.capacity.level(clock.now);
    health.rpc.admission=()=>({schedulerSparePercent:clock.capacity.sparePercent(clock.now),slowing:false});
    return createUnreadHistory(client,{account,userId:account,historyStore,discussionStore,health,changedDiscussions,
      observeDialogs:updates.observeDialogs});
  };
  const processMessage=async(m,origin)=>{
    const id=utils.getPeerId(m.peerId), key=id+':'+m.id;
    const s=byId.get(id);
    assert.equal(!!origin,s.discussion);
    if(origin) assert.equal(origin.channelId,utils.getPeerId(s.entity));
    assert.ok(expected.has(key),'unexpected '+key);
    if((!stream || interrupt) && !interrupted && m.id===106 && s.discussion){
      interrupted=true;
      throw Error('simulated interrupted write');
    }
    if(written.has(key)) {stats.replays++;return;}
    written.set(key,clock.now);
    if(origin) stats.comments++; else stats.messages++;
    // Inject a burst with other pages in flight after the restart.
    if (wave===1 && !origin) {
      wave++;
      changedDiscussions.add(utils.getPeerId(active.entity));
      const first = active.count;
      active.count += 18;
      issue(active,first);
      const before = s.count;
      s.count += 7;
      issue(s,before);
    }
  };
  return async()=>{
    let read=scan();
    let retry=false;
    for(let pass=0;pass<80;pass++){
      if (pass) {
        const gap = health.hasBacklog || changedDiscussions.size ? unreadSchedule.minimumSweepGapMs : unreadSchedule.sweepMs;
        const due = Math.min(health.discussions.nextCheckMs() ?? Infinity,read.nextDelay() ?? Infinity);
        const retryMs = Math.ceil(unreadSchedule.retryMs * (1 + unreadSchedule.retryJitter));
        clock.ready.set(account,clock.now+(retry ? retryMs : Math.min(gap,Math.max(15000,due))));
        retry=false;
      }
      try {
        health.begin();
        await read({processMessage,isActive:()=>true,pause:()=>{}});
        health.finish();
      }
      catch(error) {
        if(!interrupted || pass!==0) throw error;
        stats.interrupted++;
        health.fail();
        retry=true;
        // Outage runs already start from a stopped reader. Also interrupt
        // a write during the resumed sweep and let the same reader retry.
        if (!stream) read=scan();
      }
      if (stream && (clock.now<1800000 || written.size!==expected.size)) continue;
      if(!stream && pass===0) {
        wave=1;
        changedDiscussions.add(utils.getPeerId(active.entity));
        for(const s of sources){
          const previous=s.count;
          s.count+=s.discussion && previous===640?350:3;
          issue(s,previous);
        }
      } else if (sources.every(s=>(s.discussion?s.state.cursor:cursors.get(utils.getPeerId(s.entity)+':0'))===s.idAt(s.count-1))){
        for(const key of expected.keys()) assert.ok(written.has(key),'missing '+key);
        if (outage) for (const [key, at] of expected) if (at < 0) stats.backlog.push(written.get(key));
        assert.equal(written.size,expected.size);
        if (!stream) assert.equal(wave,2);
        for (const key of regular) stats.messageDelay.push(written.get(key)-expected.get(key));
        for(const [key,hinted] of fresh) {
          (hinted?stats.activeDelay:stats.lastCommentDelay).push(written.get(key)-expected.get(key));
        }
        stats.expected+=expected.size;
        return;
      }
    }
    assert.fail('recovery stalled on '+account);
  };
}

// Uneven distribution of discussions across readers. Exercise contiguous
// windows and deleted IDs in the same sweep, without live sessions or peers.
const uneven = [[84,53],[32,16],[39,19],[34,18],[33,17],[90,55],[89,55],
  [81,54],[82,53],[76,59],[79,57],[38,20],[37,18]];
for(const [sessions,total,profile] of [[13,794,uneven],[13,750],[13,1200],[20,1500],[30,3000],[50,5000]]) {
  if (stream && !profile) continue;
  const clock=new Clock();
  const time=Date.now;
  const monotonic=performance.now;
  // Synthetic posts start at Unix second 1. Keep the clock in the same epoch.
  Date.now=()=>300000+outage*60000+clock.now;
  const stats={backlog:[],messageDelay:[],expected:0,messages:0,comments:0,oldComments:0,replays:0,interrupted:0,lastCommentDelay:[],activeDelay:[]};
  const buckets=Array.from({length:sessions},()=>[]);
  if (profile) {
    let index=0;
    for (const [n,[size,feeds]] of profile.entries()) {
      for (let i=0;i<size;i++) buckets[n].push(source(index++,i<feeds,i%3===0?2:1));
    }
  } else for(let i=0;i<total;i++) buckets[Math.floor(i*sessions/total)].push(source(i));
  assert.equal(buckets.reduce((sum,rows)=>sum+rows.length,0),total);
  const tasks=buckets.map((sources,i)=>reader(String(i+1),sources,clock,stats));
  clock.arrivals.sort((a,b)=>b.at-a.at);
  const started=performance.now();
  // Let association TTLs, capacity estimates and elapsed sweep times use
  // the same virtual seconds as the deadlines and publication dates.
  performance.now=()=>clock.now;
  try { await Promise.all(tasks.map(run=>run())); }
  finally { Date.now=time; performance.now=monotonic; }
  assert.equal(clock.arrivals.length,0);
  assert.equal(stats.interrupted,stream && !interrupt ? 0 : sessions);
  assert.equal(stats.messages+stats.comments,stats.expected);
  const {lastCommentDelay,activeDelay,messageDelay,backlog,...totals}=stats;
  const distribution = values => {
    values.sort((a,b)=>a-b);
    const seconds = p => Math.round(values[Math.ceil(p*values.length)-1]/1000);
    return {n:values.length,p50:seconds(.5),p90:seconds(.9),p95:seconds(.95),max:seconds(1)};
  };
  const samples=[...activeDelay,...lastCommentDelay];
  console.log(JSON.stringify({sessions,total,stream,withHeads,silent,outage,upgrade,interrupt,burst,...totals,requests:clock.requests,
    ...(outage && {backlogSinceRestart:distribution(backlog)}),
    deliveredWithin5m:samples.filter(ms=>ms<=300000).length,
    commentsPollAndHints:distribution([...activeDelay,...lastCommentDelay]),
    hints:distribution(activeDelay),poll:distribution(lastCommentDelay),messagePoll:distribution(messageDelay),
    virtualSeconds:Math.round(clock.now/1000),elapsedMs:Math.round(performance.now()-started)}));
  if (stream) {
    assert.equal(samples.length+stats.oldComments,stats.comments);
    assert.ok(samples.length && samples.every(ms=>ms>=0 && ms<=300000),
      'at least one stream comment missed the five-minute deadline');
  }
}
