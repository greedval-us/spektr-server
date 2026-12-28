// Offline deterministic load run. Actual readers, rotation, message verification,
// workload selection and pacing policy. Only Telegram I/O, waits and storage are simulated.
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { createUnreadHistory } from '../src/modules/matches/infrastructure/telegram/unread-history.js';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { RequestOrder } from '../src/telegram/request-priority.ts';
import { CapacityWindow } from '../src/telegram/capacity-window.ts';
import { GlobalPace } from '../src/telegram/global-pace.ts';
import { telegramRequestSchedule as schedule } from '../src/config/telegram.js';

class Clock {
  now = 0;
  requests = 0;
  pace = new GlobalPace(schedule.globalGapMs,true);
  capacity = new CapacityWindow(schedule.globalGapMs);
  queue = new Set();
  order = new RequestOrder(true);
  ready = new Map();

  submit(account, priority, run) {
    const item = { ...Promise.withResolvers(), account, priority, run, probe:false,
      ready: this.ready.get(account) ?? 0 };
    this.queue.add(item);
    if (this.queue.size === 1) setImmediate(()=>this.tick());
    return item.promise;
  }

  tick() {
    this.now = Math.max(this.now,this.pace.nextAt(this.now),Math.min(...Array.from(this.queue,t=>t.ready)));
    const job = this.order.take(this.queue,t=>t.ready <= this.now);
    this.pace.started(this.now);
    this.capacity.started(this.now);
    this.ready.set(job.account,this.now+schedule.accountGapMs);
    this.requests++;
    Promise.resolve().then(job.run).then(job.resolve,job.reject);
    if (this.queue.size) setImmediate(()=>this.tick());
  }
}

function source(index) {
  const discussion = index % 2 === 0;
  const entity = new Api.Channel({ id:BigInt(1000+index),date:1,accessHash:1n,
    broadcast:discussion,hasLink:discussion,megagroup:!discussion });
  const group = discussion ? new Api.Channel({id:BigInt(100000+index),date:1,accessHash:2n,megagroup:true,left:true}) : entity;
  const peerId=utils.getPeer(group), fromId=utils.getPeer(entity);
  const root = new Api.Message({peerId,fromId,id:5,date:1,message:'root',
    fwdFrom:new Api.MessageFwdHeader({date:1,fromId,channelPost:9,savedFromPeer:fromId,savedFromMsgId:9})});
  const count = index%31===0 ? 640 : 8+index%17;
  const state={cursor:99,startedAt:100,offsetId:0};
  return { entity,group,discussion,root,count,state,peerId };
}

function reader(account,sources,clock,stats) {
  const byId = new Map(), cursors=new Map(), expected=new Map(), written=new Map();
  const chats=sources.map(s=>s.entity);
  let lastDiscussionId=null, lastHistoryChat=null, interrupted=false;
  const fresh=new Map(), regular=new Set();
  let wave=0;
  const changedDiscussions=new Set();
  const active=sources.find(s=>s.discussion && s.count===640) ?? sources.find(s=>s.discussion);
  const issue = (s,first) => {
    const id=utils.getPeerId(s.group);
    for(let i=first;i<s.count;i++) {
      const key=id+':'+(100+i*2);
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
    issue(s,0);
  }
  const client={
    withDispatchCheck(check,fn,kind) {
      return clock.submit(account,kind,()=>{check();return fn();});
    },
    async invoke(rpc) {
      if (rpc instanceof Api.messages.GetDialogs) {
        const dialogs=sources.map(s=>new Api.Dialog({peer:utils.getPeer(s.entity),
          topMessage:s.discussion?9:98+2*s.count,readInboxMaxId:0,unreadCount:0}));
        return new Api.messages.Dialogs({chats,dialogs,messages:[],users:[]});
      }
      assert.ok(rpc instanceof Api.channels.GetFullChannel);
      const {entity,group}=byId.get(utils.getPeerId(rpc.channel));
      return {fullChat:{id:entity.id,linkedChatId:group.id},chats:[entity,group]};
    },
    async getMessages(peer,q) {
      const s=byId.get(utils.getPeerId(peer));
      if(q.ids) {assert.deepEqual(q.ids,[5]);return [s.root];}
      const rows=[];
      for(let i=q.reverse?0:s.count-1; i>=0 && i<s.count && rows.length<q.limit; i+=q.reverse?1:-1) {
        const id=100+2*i;
        if(id<=q.minId || id>=q.maxId || id>=q.offsetId) continue;
        const date=100+Math.floor(i/4);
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
  const discussionStore={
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
  const scan=()=>{
    const health=new SessionHealth(900000);
    health.rpc.pressure=()=>clock.capacity.level(clock.now);
    return createUnreadHistory(client,{account,userId:account,historyStore,discussionStore,health,changedDiscussions});
  };
  const processMessage=async(m,origin)=>{
    const id=utils.getPeerId(m.peerId), key=id+':'+m.id;
    const s=byId.get(id);
    assert.equal(!!origin,s.discussion);
    if(origin) assert.equal(origin.channelId,utils.getPeerId(s.entity));
    assert.ok(expected.has(key),'unexpected '+key);
    if(!interrupted && m.id===106 && s.discussion){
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
    for(let pass=0;pass<80;pass++){
      if (pass) clock.ready.set(account,clock.now+Math.min(60000,Math.max(15000,read.nextDelay() ?? Infinity)));
      try {await read({processMessage,isActive:()=>true,pause:()=>{}});}
      catch(error) {
        if(!interrupted || pass!==0) throw error;
        stats.interrupted++;
        read=scan();
      }
      if(pass===0) {
        wave=1;
        changedDiscussions.add(utils.getPeerId(active.entity));
        for(const s of sources){
          const previous=s.count;
          s.count+=s.discussion && previous===640?350:3;
          issue(s,previous);
        }
      } else if (sources.every(s=>(s.discussion?s.state.cursor:cursors.get(utils.getPeerId(s.entity)+':0'))===98+2*s.count)){
        for(const key of expected.keys()) assert.ok(written.has(key),'missing '+key);
        assert.equal(written.size,expected.size);
        assert.equal(wave,2);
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

for(const [sessions,total] of [[13,750],[13,1200],[20,1500],[30,3000],[50,5000]]) {
  const clock=new Clock();
  const time=Date.now;
  // Synthetic posts start at Unix second 1. Keep the clock in the same epoch.
  Date.now=()=>300000+clock.now;
  const stats={messageDelay:[],expected:0,messages:0,comments:0,replays:0,interrupted:0,lastCommentDelay:[],activeDelay:[]};
  const buckets=Array.from({length:sessions},()=>[]);
  for(let i=0;i<total;i++) buckets[Math.floor(i*sessions/total)].push(source(i));
  assert.equal(buckets.reduce((sum,rows)=>sum+rows.length,0),total);
  const tasks=buckets.map((sources,i)=>reader(String(i+1),sources,clock,stats));
  const started=performance.now();
  try { await Promise.all(tasks.map(run=>run())); } finally { Date.now=time; }
  assert.equal(stats.interrupted,sessions);
  assert.equal(stats.messages+stats.comments,stats.expected);
  const {lastCommentDelay,activeDelay,messageDelay,...totals}=stats;
  const distribution = values => {
    values.sort((a,b)=>a-b);
    const seconds = p => Math.round(values[Math.ceil(p*values.length)-1]/1000);
    return {n:values.length,p50:seconds(.5),p90:seconds(.9),p95:seconds(.95),max:seconds(1)};
  };
  console.log(JSON.stringify({sessions,total,...totals,requests:clock.requests,
    commentsPollAndHints:distribution([...activeDelay,...lastCommentDelay]),
    hints:distribution(activeDelay),poll:distribution(lastCommentDelay),messagePoll:distribution(messageDelay),
    virtualSeconds:Math.round(clock.now/1000),elapsedMs:Math.round(performance.now()-started)}));
}
