// Offline deterministic load run. Actual readers, rotation, message verification,
// workload selection and pacing policy. Only Telegram I/O, waits and storage are simulated.
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { createUnreadHistory } from '../src/modules/matches/infrastructure/telegram/unread-history.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { CommentWindow } from '../src/modules/matches/domain/comment-window.ts';
import { RequestOrder } from '../src/telegram/request-priority.ts';
import { RequestQueue } from '../src/telegram/request-queue.ts';
import { CapacityWindow } from '../src/telegram/capacity-window.ts';
import { GlobalPace } from '../src/telegram/global-pace.ts';
import { AccountPace } from '../src/telegram/account-pace.ts';
import { telegramRequestSchedule as schedule, unreadSchedule } from '../src/config/telegram.js';
import { multiThreadReaders, multiThreadEpoch, multiThreadDiscussion, multiThreadDuration, multiThreadTraffic } from './multi-thread-load.js';

const multiThread = process.argv.includes('--multi-thread');
const stream = multiThread || process.argv.includes('--stream');
const withHeads = process.argv.includes('--dialog-heads');
const barePosts = process.argv.includes('--bare-posts');
assert.ok(!barePosts || (multiThread && !withHeads), '--bare-posts requires --multi-thread without --dialog-heads');
const signals = process.argv.includes('--signals');
const silent = multiThread ? !signals : process.argv.includes('--no-hints');
assert.ok(!signals || (multiThread && !process.argv.includes('--no-hints')), '--signals requires --multi-thread without --no-hints');
const upgrade = process.argv.includes('--from-037');
const interrupt = process.argv.includes('--interrupt');
const burst = process.argv.includes('--burst');
const outage = Number(process.argv.find(arg => arg.startsWith('--outage='))?.split('=')[1] ?? 0);
const epoch = multiThread ? multiThreadEpoch : 0;
const start = (epoch+300+outage*60)*1000;
assert.ok(outage === 0 || (stream && [30,360,1440].includes(outage)));
assert.ok(!upgrade || outage);
assert.ok(!interrupt || outage);
assert.ok(!burst || stream);

class Clock {
  arrivals = [];
  now = 0;
  requests = 0;
  windowRequests = 0;
  last = -Infinity;
  pace = new GlobalPace(schedule.globalGapMs,true);
  capacity = new CapacityWindow(schedule.globalGapMs);
  queue = new Set();
  order = new RequestOrder(true, () => this.now, 10 * 60_000);
  accounts = new Map();
  ready = new Map();
  responses = [];
  waiting = [];
  scheduled = false;

  submit(account, priority, run, queued=this.now) {
    if (!this.accounts.has(account)) this.accounts.set(account,new AccountPace(schedule.accountGapMs));
    const item = { ...Promise.withResolvers(), account, priority, run, probe:false,
      queued,
      ready: Math.max(this.ready.get(account) ?? 0, this.accounts.get(account).readyAt) };
    this.queue.add(item);
    this.scheduleTick();
    return item.promise;
  }

  at(at, complete) {
    this.responses.push({at,complete});
    this.responses.sort((a,b)=>b.at-a.at);
    this.scheduleTick();
  }

  sleep(ms) {
    return new Promise(resolve=>this.at(this.now+ms,resolve));
  }

  scheduleTick() {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.tick();
    });
  }

  tick() {
    const dispatch = Math.max(this.now,this.pace.nextAt(this.now),Math.min(...Array.from(this.queue,t=>t.ready)));
    const response = this.responses.at(-1);
    this.now = Math.min(dispatch, response?.at ?? Infinity);
    while (this.arrivals.length && this.arrivals.at(-1).at <= this.now) this.arrivals.pop().deliver();
    if (response && response.at <= dispatch) {
      this.responses.pop().complete();
      if (this.queue.size || this.responses.length) this.scheduleTick();
      return;
    }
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
    if (multiThread) {
      if (this.now < multiThreadDuration) this.windowRequests++;
      this.waiting.push(this.now-job.queued);
      // Queue delay follows the real pacing/order policies. Only the wire delay
      // is synthetic. Other accounts continue sending while this one awaits I/O.
      const delay = this.requests % 19 ? 80 + this.requests * 71 % 340 : 2200;
      const respond = complete => this.at(this.now+delay,complete);
      Promise.resolve().then(job.run).then(value=>respond(()=>job.resolve(value)), error=>respond(()=>job.reject(error)));
    } else Promise.resolve().then(job.run).then(job.resolve,job.reject);
    if (this.queue.size) this.scheduleTick();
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
  const fresh=new Map(), regular=new Set(), olderPosts=new Set();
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
      // Publish at predetermined times, independently of reader speed.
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
      const traffic = multiThread ? multiThreadTraffic(s,i,burst) : [{at:burst ? 0 : (i * 977 % 1800) * 1000,count:1+i%7}];
      s.dates=[];
      for (const {at,count,post} of traffic) clock.arrivals.push({at,deliver(){
        const first=s.count;
        s.count += count;
        const hinted=!silent && i%2===0;
        if(s.discussion && hinted && (!multiThread || post)) changedDiscussions.add(utils.getPeerId(s.entity));
        for(let j=first;j<s.count;j++) {
          s.dates[j]=multiThread ? start+at : Date.now();
          if (s.fixture && !post) {
            s.fixture.ordinary.add(j);
            continue;
          }
          if(s.fixture) s.fixture.posts[j]=post;
          const key=utils.getPeerId(s.group)+':'+s.idAt(j);
          expected.set(key,at);
          if (s.discussion) {
            fresh.set(key,hinted);
            if (post && post!==9) olderPosts.add(key);
          } else regular.add(key);
        }
      }});
    }
  }
  const queue=new RequestQueue(128);
  const signal=new AbortController().signal;
  const scheduleRead=(kind,run) => {
    if (!multiThread) return clock.submit(account,kind,run);
    const queued=clock.now;
    return queue.enqueue('read',signal,()=>clock.submit(account,kind,run,queued),kind);
  };
  async function refreshMemberships() {
    // Simulate the competing once-a-minute membership poll on this account.
    while (clock.now+60000<multiThreadDuration) {
      await clock.sleep(60000);
      await scheduleRead('maintenance',()=>{ stats.membershipRequests++; });
    }
  }
  const client={
    withDispatchCheck(check,fn,kind) {
      return scheduleRead(kind,()=>{check();return fn();});
    },
    async invoke(rpc) {
      if (rpc instanceof Api.messages.GetDialogs) {
        const dialogs=sources.map(s=>new Api.Dialog({peer:utils.getPeer(s.entity),
          topMessage:s.discussion?9:s.idAt(s.count-1),readInboxMaxId:0,unreadCount:0}));
        const messages=barePosts ? sources.filter(s=>s.discussion).map(s=>new Api.Message({
          id:9,peerId:utils.getPeer(s.entity),date:multiThreadEpoch,post:true,message:'post',
        })) : stream && withHeads ? sources.filter(s=>s.discussion).map(s=>s.fixture?.dialogPost() ?? new Api.Message({
          id:9, peerId:utils.getPeer(s.entity), date:1, post:true, message:'post',
          replies:new Api.MessageReplies({comments:true, channelId:s.group.id, replies:s.count, maxId:s.idAt(s.count-1)}),
        })) : [];
        return new Api.messages.Dialogs({chats,dialogs,messages,users:[]});
      }
      if (rpc instanceof Api.messages.GetDiscussionMessage) {
        const {entity,group,fixture,root:single}=byId.get(utils.getPeerId(rpc.peer));
        if (!fixture) assert.equal(rpc.msgId,9);
        const root=fixture ? fixture.lookup(rpc.msgId,'getDiscussionMessage') : single;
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
        if(s.fixture) s.fixture.lookup(q.replyTo,'getReplies');
        else assert.equal(q.replyTo,9);
      }
      if(q.ids && s.fixture) return q.ids.map(id=>s.fixture.byRoot.get(id));
      if(q.ids) {assert.deepEqual(q.ids,[5]);return [s.root];}
      const rows=[];
      for(let i=q.reverse?0:s.count-1; i>=0 && i<s.count && rows.length<q.limit; i+=q.reverse?1:-1) {
        const id=s.idAt(i);
        if(id<=q.minId || id>=q.maxId || id>=q.offsetId) continue;
        const post=s.fixture?.ordinary.has(i) ? undefined : s.fixture?.postAt(i);
        if (s.fixture && q.replyTo && q.replyTo!==post) continue;
        const root=s.fixture ? s.fixture.roots.get(post)?.id : 5;
        const date=stream && i>=s.before ? Math.floor(s.dates[i]/1000) :
          stream && outage && i ? epoch+300+Math.floor((outage*60-1)*(i-1)/Math.max(1,s.before-2)) : epoch+100+Math.floor(i/4);
        rows.push(new Api.Message({peerId:s.peerId,id,date,message:String(id),
          ...(s.discussion && root && {replyTo:new Api.MessageReplyHeader({replyToMsgId:root})})}));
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
  if ((multiThread || outage) && !upgrade) for (const s of sources.filter(s=>s.discussion)) {
    const channelId=utils.getPeerId(s.entity);
    const checkedAt=epoch*1000+(multiThread && !outage ? 0 : 300000);
    hints.set(channelId,{channelId,groupId:utils.getPeerId(s.group),cursor:100,checkedAt,nextAt:checkedAt+240000,
      comments:0,requests:2,roots:s.fixture?.previous ?? [],day:emptyActivity,week:emptyActivity,hours:Array(24).fill(0)});
  }
  const discussionStore={
    async loadHints(){return structuredClone(hints);},
    async previousGroups(){
      return new Map(upgrade ? sources.filter(s=>s.discussion && s.state.cursor>0)
        .map(s=>[utils.getPeerId(s.entity),utils.getPeerId(s.group)]) : []);
    },
    async saveHints(_, rows){
      if (multiThread) for (const row of rows) {
        if (row.checkedAt >= start+multiThreadDuration) continue;
        stats.checks.push(row.durationMs);
        stats.checkRequests+=row.requests;
      }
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
    if (s.fixture) {
      const index=(m.id-100)/(s.idAt(1)-100);
      assert.equal(Number(origin.postId),s.fixture.postAt(index),'wrong discussion post');
      if (index>=s.before) assert.equal(m.date*1000,start+expected.get(key),'wrong publication date');
    }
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
  async function collect(){
    let read=scan();
    let retry=false;
    // A quiet reader can wake every 15 s throughout all 52 minutes.
    const passes=multiThread ? Math.ceil(multiThreadDuration/15000)+120 : 80;
    for(let pass=0;pass<passes;pass++){
      if (pass) {
        const gap = health.hasBacklog || changedDiscussions.size ? unreadSchedule.minimumSweepGapMs : unreadSchedule.sweepMs;
        const due = Math.min(health.discussions.nextCheckMs() ?? Infinity,read.nextDelay() ?? Infinity);
        const retryMs = Math.ceil(unreadSchedule.retryMs * (1 + unreadSchedule.retryJitter));
        const delay=retry ? retryMs : Math.min(gap,Math.max(15000,due));
        if (multiThread) await clock.sleep(delay);
        else clock.ready.set(account,clock.now+delay);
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
      if (stream && (clock.now<(multiThread ? multiThreadDuration : 1800000) || written.size!==expected.size)) continue;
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
        for (const key of olderPosts) stats.older.push(written.get(key)-expected.get(key));
        for(const [key,hinted] of fresh) {
          (hinted?stats.activeDelay:stats.lastCommentDelay).push(written.get(key)-expected.get(key));
        }
        stats.expected+=expected.size;
        return;
      }
    }
    assert.fail('recovery stalled on '+account+' at '+clock.now+' ms; missing '+(expected.size-written.size)+' keys');
  }
  return multiThread ? () => Promise.all([collect(),refreshMemberships()]) : collect;
}

// Uneven distribution of discussions across readers. Exercise contiguous
// windows and deleted IDs in the same sweep, without live sessions or peers.
const uneven = [[84,53],[32,16],[39,19],[34,18],[33,17],[90,55],[89,55],
  [81,54],[82,53],[76,59],[79,57],[38,20],[37,18]];
const runs = multiThread ? [[13,795,multiThreadReaders]] : [[13,794,uneven],[13,750],[13,1200],[20,1500],[30,3000],[50,5000]];
for(const [sessions,total,profile] of runs) {
  if (stream && !profile) continue;
  const clock=new Clock();
  const time=Date.now;
  const monotonic=performance.now;
  // Every relative delay is measured from the simulated restart.
  Date.now=()=>start+clock.now;
  const stats={backlog:[],messageDelay:[],expected:0,messages:0,comments:0,oldComments:0,replays:0,interrupted:0,lastCommentDelay:[],activeDelay:[]};
  const buckets=Array.from({length:sessions},()=>[]);
  if (profile) {
    if (multiThread) Object.assign(stats,{checks:[],checkRequests:0,membershipRequests:0,older:[],multi:0,single:0,invalid:{getReplies:0,getDiscussionMessage:0}});
    let index=0, discussion=0;
    for (const [n,[size,feeds,multi]] of profile.entries()) {
      for (let i=0;i<size;i++) {
        const s=source(index++,i<feeds,i%3===0?2:1);
        // Permute the inventory so active threads do not always get the first slots.
        if (multiThread && s.discussion) s.fixture=multiThreadDiscussion(s,discussion++,i*29%feeds<multi,stats);
        buckets[n].push(s);
      }
    }
    if (multiThread) {
      assert.equal(discussion,465);
      assert.equal(stats.multi,109);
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
  if (multiThread) {
    const oldest=Math.min(...buckets.flat().flatMap(s=>s.fixture?.previous.map(root=>root.postDate) ?? []));
    const end=Math.floor((start+clock.now)/1000);
    assert.ok(CommentWindow.open(oldest,end),'fixture expired before the last sweep');
    stats.oldestPostHoursAtEnd=+((end-oldest)/3600).toFixed(2);
  }
  const {lastCommentDelay,activeDelay,messageDelay,backlog,checks,older,...totals}=stats;
  const distribution = values => {
    values.sort((a,b)=>a-b);
    const seconds = p => Math.round(values[Math.ceil(p*values.length)-1]/1000);
    return {n:values.length,p50:seconds(.5),p90:seconds(.9),p95:seconds(.95),p99:seconds(.99),max:seconds(1)};
  };
  const samples=[...activeDelay,...lastCommentDelay];
  console.log(JSON.stringify({sessions,total,stream,withHeads,silent,outage,upgrade,interrupt,burst,...totals,requests:clock.requests,
    ...(outage && {backlogSinceRestart:distribution(backlog)}),
    ...(multiThread && {profile:'multi-thread',barePosts,windowMinutes:multiThreadDuration/60000,windowRequests:clock.windowRequests,
      requestsPerMinute:+(clock.windowRequests*60000/multiThreadDuration).toFixed(2),
      olderPosts:distribution(older),checkSeconds:distribution(checks),
      waitSeconds:distribution(clock.waiting),requestsPerCheck:+(stats.checkRequests/checks.length).toFixed(2),
      deliveredWithin30m:samples.filter(ms=>ms<=1800000).length,
      olderWithin30m:older.filter(ms=>ms<=1800000).length}),
    deliveredWithin5m:samples.filter(ms=>ms<=300000).length,
    commentsPollAndHints:distribution([...activeDelay,...lastCommentDelay]),
    hints:distribution(activeDelay),poll:distribution(lastCommentDelay),messagePoll:distribution(messageDelay),
    virtualSeconds:Math.round(clock.now/1000),elapsedMs:Math.round(performance.now()-started)}));
  if (stream) {
    assert.equal(samples.length+stats.oldComments,stats.comments);
    if (multiThread) {
      assert.equal(samples.length,1314,'unexpected fresh comment count');
      assert.equal(older.length,931,'unexpected number of comments under older posts');
      if (withHeads || barePosts) assert.equal(stats.invalid.getReplies+stats.invalid.getDiscussionMessage,0,
        'top posts without a discussion should not cause speculative thread reads');
      assert.ok(checks.length && stats.membershipRequests);
      assert.ok(samples.every(ms=>ms>=0 && ms<=1800000),'missed the thirty-minute deadline');
    } else assert.ok(samples.length && samples.every(ms=>ms>=0 && ms<=300000),
      'at least one stream comment missed the five-minute deadline');
  }
}
