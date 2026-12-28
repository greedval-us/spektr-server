import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { scanDiscussionPosts } from '../src/modules/matches/infrastructure/telegram/discussion-posts.js';

test.beforeEach(t => { t.mock.method(Date, 'now', () => 200_000); });

const channel = new Api.Channel({ id: 112n, accessHash: 15n, broadcast: true, date: 50 });
const group = new Api.Channel({ id: 116n, megagroup: true, accessHash: 48n, left: true });
const groupId = utils.getPeerId(group);
const post = id => new Api.Message({ id, date: 35, post: true, peerId: utils.getPeer(channel),
  replies: new Api.MessageReplies({ comments: true, channelId: group.id, replies: 3, maxId: 110 }) });
const comment = (id, date) => new Api.Message({ id, date, peerId: utils.getPeer(group) });

test('ignores protected posts and roots and advances past disappearing comments', async () => {
  const saved = [];
  const checked = [];
  const cursors = [];
  const options = { channel, groupId, userId: '77', monitoringStartedAt: 0, isActive: () => true,
    request: run => run(), client: { getMessages: async (_peer, query) => query.replyTo
      ? [Object.assign(comment(109, 50), { ttlPeriod: 5 }), comment(110, 51)]
      : [Object.assign(post(1), { noforwards: true }), post(2), post(3)] },
    invoke: async rpc => {
      if (rpc instanceof Api.messages.ReadDiscussion) return true;
      checked.push(rpc.msgId);
      return { messages: [Object.assign(comment(30, 35), { noforwards: rpc.msgId === 2 })], chats: [group] };
    },
    store: { open: async () => ({ cursor: 10, startedAt: 0, offsetId: 0 }),
      threadCursors: async () => new Map(), advanceThread: async ({ cursor }) => cursors.push(cursor) },
    processMessage: async (message, origin) => saved.push([message.id, origin.postId]),
  };
  await scanDiscussionPosts(options);
  assert.deepEqual(checked, [1, 2, 3]);
  assert.deepEqual(saved, [[110, '3']]);
  assert.deepEqual(cursors, [110, 110, 110]);
});

test('a private group timeline falls back to threads of recent, older and updated posts, and resumes after failure', async () => {
  const cursors = new Map();
  const saved = [];
  const receipts = [];
  let offset = 32;
  const store = {
    open: async () => ({ cursor: 0, startedAt: 100, offsetId: offset }),
    setRotation: async ({ offsetId }) => { offset = offsetId; },
    threadCursors: async () => new Map(cursors),
    advanceThread: async ({ postId, cursor }) => cursors.set(postId, cursor),
  };
  const client = { async getMessages(peer, opts) {
    assert.equal(utils.getPeerId(peer), utils.getPeerId(channel));
    if (!opts.replyTo) return opts.offsetId ? [post(23)] : [post(92)];
    if (opts.offsetDate) return [comment(108, 99)];
    assert.equal(opts.minId, 108);
    return [comment(109, 100), comment(110, 110)];
  } };
  const options = { channel, groupId, client, userId: '991', store, isActive: () => true,
    request: run => run(), getHintedPosts: () => [post(7), post(92)],
    invoke: async rpc => {
      if (rpc instanceof Api.messages.GetDiscussionMessage) {
        return { messages: [comment(rpc.msgId + 1, 35)], chats: [group] };
      }
      assert.ok(rpc instanceof Api.messages.ReadDiscussion);
      receipts.push(rpc.readMaxId);
      return true;
    },
    processMessage: async (message, origin) => saved.push([message.id, origin.postId, origin.rootId]),
  };
  await assert.rejects(scanDiscussionPosts({ ...options, processMessage: async () => { throw Error('db offline'); } }), /db offline/);
  assert.deepEqual(receipts, []);
  assert.equal(cursors.size, 0);
  assert.equal(offset, 32);
  await scanDiscussionPosts(options);
  assert.equal(offset, 0);
  assert.deepEqual(saved, [[109,'7','8'],[110,'7','8'],[109,'92','93'],[110,'92','93'],[109,'23','24'],[110,'23','24']]);
  assert.deepEqual(receipts, [110,110,110]);
  await scanDiscussionPosts(options);
  assert.equal(saved.length, 6);
});

test('stopping during a read receipt leaves the thread checkpoint and rotation intact', async () => {
  let active = true;
  const writes = [];
  const options = {
    channel, groupId, userId: '77', isActive: () => active, request: run => run(),
    store: {
      open: async () => ({ startedAt: 50, cursor: 90, offsetId: 10 }),
      threadCursors: async () => new Map(), advanceThread: row => writes.push(row), setRotation: row => writes.push(row),
    },
    client: { getMessages: async (_peer, query) => query.replyTo ? [comment(100, 60)] : [post(7)] },
    invoke: async rpc => {
      if (rpc instanceof Api.messages.GetDiscussionMessage) return { messages: [comment(8, 35)], chats: [group] };
      assert.ok(rpc instanceof Api.messages.ReadDiscussion);
      active = false;
      return true;
    },
    processMessage: async () => {},
  };
  await scanDiscussionPosts(options);
  assert.equal(active, false);
  assert.deepEqual(writes, []);
});

test('one batched cursor read covers hints and both windows, and a busy recent thread does not block rotation', async () => {
  const windows = from => Array.from({ length: 8 }, (_, i) => post(from - i));
  const loads = [];
  const rotations = [];
  const store = {
    open: async () => ({ cursor: 0, startedAt: 0, offsetId: 60 }),
    threadCursors: async ({ channelId, postIds }) => {
      assert.equal(channelId, utils.getPeerId(channel));
      loads.push(postIds);
      return new Map(postIds.filter(id => id !== 95).map(id => [id, 110]));
    },
    advanceThread: async ({ postId }) => assert.equal(postId, 95),
    setRotation: async ({ offsetId }) => rotations.push(offsetId),
  };
  const more = await scanDiscussionPosts({
    store, channel, groupId, userId: '77', isActive: () => true,
    getHintedPosts: () => [post(95), post(2)], request: run => run(),
    client: { getMessages: async (_peer, query) => {
      if (query.replyTo) {
        assert.equal(query.replyTo, 95);
        return query.offsetDate ? [] : Array.from({ length: 100 }, (_, i) => comment(i + 1, 60));
      }
      return windows(query.offsetId ? 59 : 99);
    } },
    invoke: async () => ({ messages: [comment(1, 35)], chats: [] }),
    processMessage: async () => {},
  });
  assert.equal(more, true);
  assert.equal(loads.length, 1);
  assert.equal(loads[0].length, 17);
  assert.deepEqual(rotations, [52]);
});

test('restricted timeline fallback recovers a stale thread without skipping the boundary second', async () => {
  const saved = [];
  let cursor = 3;
  const entry = post(7);
  entry.replies.maxId = 803;
  const options = { channel, groupId, userId: '77', monitoringStartedAt: 100, localProgress: true,
    isActive: () => true, request: run => run(),
    store: {
      open: async () => ({ startedAt: 100, cursor: 0, offsetId: 0 }),
      threadCursors: async () => new Map([[7,cursor]]),
      advanceThread: async row => { cursor = row.cursor; },
    },
    client: { getMessages: async (_peer, query) => {
      if (!query.replyTo) return [entry];
      if (query.offsetDate) return [comment(800,99)];
      return query.minId === 800 ? [comment(801,100),comment(802,100),comment(803,101)] :
        Array.from({length:100},(_,i)=>comment(i+4,80));
    } },
    invoke: async () => ({ messages:[comment(1,35)], chats:[group] }),
    processMessage: async m => saved.push(m.id),
  };
  await scanDiscussionPosts(options);
  assert.deepEqual(saved,[801,802,803]);
  assert.equal(cursor,803);
});

test('unresolved historical thread receives fresh comments and releases post rotation',async()=>{
  const saved=[];
  let position=75;
  const source=post(21);
  source.replies.maxId=800;
  await scanDiscussionPosts({channel,groupId,userId:'1',monitoringStartedAt:100,localProgress:true,
    isActive:()=>true,request:f=>f(),invoke:async()=>({messages:[comment(1,35)],chats:[group]}),
    store:{open:async()=>({startedAt:100,cursor:0,offsetId:position}),threadCursors:async()=>new Map([[21,99]]),
      setRotation:async row=>{position=row.offsetId;},advanceThread:async()=>assert.fail('unexpected advance')},
    client:{getMessages:async(_,q)=>{
      if(!q.replyTo) return q.offsetId?[source]:[];
      if(q.reverse) return Array.from({length:100},(_,i)=>comment(100+i,50));
      if(q.offsetDate || q.offsetId) return [];
      return [comment(800,101)];
    }},
    processMessage:async m=>saved.push(m.id)});
  assert.equal(position,0);
  assert.deepEqual(saved,[800]);
});

test('an overdue thread outside both post pages retries by ID and survives a failed checkpoint',async()=>{
  const {BoundaryRegistry}=await import('../src/modules/matches/domain/boundary-registry.ts');
  const source=['discussion',utils.getPeerId(channel),groupId,21].join(':');
  const boundaries=new BoundaryRegistry('reader',[{source,start:100,cursor:99,upper:0,reason:'empty_page',attempt:1,retryAt:1}]);
  let cursor=99, fail=true;
  const writes=new Set();
  const options={channel,groupId,userId:'1',boundaries,monitoringStartedAt:100,localProgress:true,
    isActive:()=>true,request:run=>run(),invoke:async()=>({messages:[comment(1,35)],chats:[group]}),
    store:{open:async()=>({startedAt:100,cursor:0,offsetId:0}),threadCursors:async()=>new Map([[21,cursor]]),
      advanceThread:async row=>{if (fail) throw Error('checkpoint');cursor=row.cursor;}},
    client:{getMessages:async(_,q)=>{
      if(q.ids){assert.deepEqual(q.ids,[21]);return [post(21)];}
      if(!q.replyTo) return [];
      assert.equal(q.replyTo,21);
      return [comment(100,100),comment(110,102)];
    }},processMessage:async m=>writes.add(m.id)};
  await assert.rejects(scanDiscussionPosts(options),/checkpoint/);
  assert.equal(boundaries.due().length,1);
  fail=false;
  await scanDiscussionPosts(options);
  assert.deepEqual([...writes],[100,110]);
  assert.equal(cursor,110);
  assert.equal(boundaries.due().length,0);
});

test('thread recovery respects its own peers only and retains the cursor on denied access', async () => {
  const saved = [], advanced = [];
  const unrelated = new Api.Channel({id:998877n,noforwards:true});
  const denied = new Api.ChannelForbidden({id:group.id, accessHash:1n,title:'Blocked'});
  await scanDiscussionPosts({
    channel,groupId,userId:'77',monitoringStartedAt:0,isActive:()=>true,request:run=>run(),
    client:{getMessages:async (_,query)=>query.replyTo ? [comment(110,55)] : [post(1),post(2)]},
    invoke:async rpc=>rpc instanceof Api.messages.GetDiscussionMessage ?
      {messages:[comment(10,35)],chats:rpc.msgId===1 ? [unrelated,group] : [denied]} : true,
    store:{open:async()=>({cursor:0,startedAt:0,offsetId:0}),threadCursors:async()=>new Map(),
      advanceThread:async row=>advanced.push(row.postId)},
    processMessage:async (_,origin)=>saved.push(origin.postId),
  });
  assert.deepEqual(saved,['1']);
  assert.deepEqual(advanced,[1]);
});
