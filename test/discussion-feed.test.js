import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { scanDiscussionFeed } from '../src/modules/matches/infrastructure/telegram/discussion-feed.js';
import { sampleThread } from '../src/modules/matches/infrastructure/telegram/discussion-thread-head.ts';
import { MemberHeads } from '../src/modules/matches/infrastructure/telegram/discussion-member-heads.ts';
import { DiscussionProgress } from '../src/modules/matches/domain/discussion-progress.ts';
import { SweepBudget } from '../src/modules/matches/domain/sweep-budget.ts';
import { discussionSchedule } from '../src/config/telegram.js';

test.beforeEach(t => { t.mock.method(Date, 'now', () => 200_000); });

const channel = new Api.Channel({ id: 1999999001n, accessHash: 10n, broadcast: true, hasLink: true, date: 20 });
const group = new Api.Channel({ id: 1999999002n, accessHash: 11n, megagroup: true, left: true });
const user = new Api.User({ id: 7001n, firstName: 'Author' });
const key = { channelId: utils.getPeerId(channel), groupId: utils.getPeerId(group), userId: '7002' };

function msg(id, date, fields) {
  return new Api.Message({ id, date, message: String(id), peerId: utils.getPeer(group), fromId: utils.getPeer(user), ...fields });
}

function root(id, postId) {
  const fromId = utils.getPeer(channel);
  return msg(id, 30, { fromId, fwdFrom: new Api.MessageFwdHeader({ date: 29, fromId, channelPost: postId,
    savedFromPeer: fromId, savedFromMsgId: postId }) });
}

function reply(id, date, replyToMsgId, replyToTopId) {
  return msg(id, date, { replyTo: new Api.MessageReplyHeader({ replyToMsgId, replyToTopId }) });
}

function fixture(history, intercept) {
  const client = new TelegramClient(new StringSession(''), 123, 'x'.repeat(32), { floodSleepThreshold: 0, baseLogger: new Logger('none') });
  const calls = [];
  const saved = [];
  const state = { cursor: 0, startedAt: 100, offsetId: 0 };
  const chats = [channel, group];
  let paced = false;
  client.invoke = async rpc => {
    assert.ok(paced, 'each RPC must pass the session rate gate');
    paced = false;
    calls.push(rpc);
    const override = intercept?.(rpc);
    if (override !== undefined) return override;
    if (rpc instanceof Api.channels.GetFullChannel) {
      return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({ id: channel.id, linkedChatId: group.id }), chats, users: [] });
    }
    if (rpc instanceof Api.messages.ReadDiscussion) return true;
    let messages;
    if (rpc instanceof Api.channels.GetMessages) {
      messages = rpc.id.map(id => history.find(m => m.id === id) ?? new Api.MessageEmpty({ id }));
    } else if (rpc instanceof Api.messages.GetHistory) {
      const ordered = history.filter(m => !rpc.offsetDate || m.date < rpc.offsetDate).sort((a, b) => b.id - a.id);
      const offset = rpc.offsetId ? ordered.filter(m => m.id >= rpc.offsetId).length : 0;
      const first = Math.max(0, offset + rpc.addOffset);
      messages = ordered.slice(first, first + rpc.limit);
    } else assert.fail('Unexpected RPC ' + rpc.className);
    return new Api.messages.Messages({ messages, chats, users: [user] });
  };
  async function request(fn) {
    paced = true;
    return fn();
  }
  const options = { channel, client, userId: key.userId, isActive: () => true, request,
    invoke: rpc => request(() => client.invoke(rpc)),
    processMessage: async (message, origin) => saved.push({ id: message.id, sender: message.sender?.firstName, origin }),
    store: {
      open: async k => { assert.deepEqual(k, key); return { ...state }; },
      saveRecent: async (k, recent) => { assert.deepEqual(k, key); state.recent = recent; },
      advance: async ({ cursor, ...k }) => { assert.deepEqual(k, key); assert.ok(cursor > state.cursor); state.cursor = cursor; },
    },
  };
  return { calls, state, saved, options, scan: extra => scanDiscussionFeed({ ...options, ...extra }) };
}

test('early thread reads require the exact group and root and never checkpoint a historical gap', async () => {
  const linked = new Api.Channel({ id:group.id, accessHash:11n, megagroup:true, hasLink:true, left:true });
  let rows = [reply(111,175,110,5), reply(110,160,5)];
  const f = fixture([], rpc => {
    if (rpc instanceof Api.messages.GetReplies) {
      assert.equal(utils.getPeerId(rpc.peer), key.channelId);
      assert.equal(rpc.msgId,9);
      return new Api.messages.Messages({ messages:rows, chats:[channel,linked], users:[user] });
    }
    assert.ok(rpc instanceof Api.messages.GetDiscussionMessage);
    return new Api.messages.DiscussionMessage({ messages:[root(5,9)], chats:[channel,linked], users:[] });
  });
  f.state.cursor = 100;
  const read = extra => sampleThread({ ...f.options, localProgress:true, monitoringStartedAt:100,
    route:{groupId:key.groupId,postId:9}, sweep:{ links:new Map() }, ...extra }, 100,150);
  await assert.rejects(read({ processMessage: async () => { throw new Error('interrupted'); } }), /interrupted/);
  assert.deepEqual(await read(), {topId:111});
  assert.deepEqual(f.saved.map(m => m.id), [110,111]);
  rows = [reply(112,180,6)];
  assert.equal(await read(), undefined);
  rows = [msg(113,185,{peerId:utils.getPeer(channel)})];
  assert.equal(await read(), undefined);
  rows = [reply(114,190,5)];
  linked.noforwards = true;
  assert.equal(await read(),null);
  await assert.rejects(read({ request:async () => { throw new Error('FLOOD_WAIT_600'); } }), /FLOOD_WAIT_600/);
  assert.equal(f.saved.length,2);
  assert.equal(f.state.cursor,100);
  assert.equal(f.state.recent,undefined);
});

test('batched dialog heads use the SDK peer conversion and only wake currently readable members', async () => {
  const { options } = fixture([]);
  const heads = new MemberHeads();
  const dialogs = { readable:new Map(), tops:new Map(), stalled:false };
  const sweep = { links:new Map() };
  const groups = [];
  for (let i=1;i<=4;i++) {
    const peer = new Api.Channel({id:BigInt(i), accessHash:11n, megagroup:true, left:i===3, noforwards:i===4});
    const groupId = utils.getPeerId(peer);
    groups.push(peer);
    dialogs.readable.set(String(i),channel);
    dialogs.readable.set(groupId,peer);
    dialogs.tops.set(groupId,10);
    sweep.links.set(String(i),{ linked:{groupId,group:peer}, expires:performance.now()+60000 });
  }
  let allowed = true;
  const read = revoke => heads.changed(dialogs, sweep, () => allowed, valid => async rpc => {
    assert.ok(rpc instanceof Api.messages.GetPeerDialogs && valid());
    await rpc.resolve(options.client,utils);
    assert.equal(rpc.peers.length,2);
    assert.ok(rpc.peers.every(p => p instanceof Api.InputDialogPeer));
    if (revoke) allowed = false;
    return { dialogs:groups.map((peer,i) => new Api.Dialog({peer:utils.getPeer(peer),topMessage:i===1 ? 10 : 11})) };
  });
  assert.deepEqual(await read(false),['1']);
  assert.deepEqual(await read(true),[]);
  assert.deepEqual([...dialogs.tops.values()],[10,10,10,10]);
});

function managed(progress = new DiscussionProgress()) {
  return { localProgress: true, monitoringStartedAt: 100,
    sweep: { progress, links: new Map(), sampled: new Set() } };
}

test('038 a current linked post replaces two lookups only with fresh Telegram evidence', async () => {
  const route = { groupId:key.groupId, postId:15 };
  const paired = new Api.Channel({ id:group.id, accessHash:group.accessHash, left:true, megagroup:true, hasLink:true });
  for (const mode of ['confirmed','relinked','protected','forbidden','partial','missing','wait']) {
    const history = [root(5,15), reply(101,101,5)];
    const f = fixture(history, rpc => {
      if (!(rpc instanceof Api.messages.GetDiscussionMessage)) return;
      assert.equal(rpc.msgId,15);
      if (mode === 'wait') throw Error('FLOOD_WAIT_45');
      if (mode === 'missing') throw Object.assign(Error('MSG_ID_INVALID'),{errorMessage:'MSG_ID_INVALID'});
      const peer = mode === 'forbidden' ? new Api.ChannelForbidden({id:group.id}) :
        mode === 'protected' ? new Api.Channel({id:group.id,noforwards:true}) : paired;
      const copy = root(5,15);
      if (mode === 'relinked') copy.peerId = new Api.PeerChannel({channelId:7777n});
      return new Api.messages.DiscussionMessage({messages:[copy],chats:mode === 'partial' ? [channel] : [channel,peer],users:[]});
    });
    f.state.cursor = 100;
    const scan = () => f.scan({ ...managed(), route });
    if (mode === 'wait') await assert.rejects(scan(), /FLOOD_WAIT/);
    else await scan();
    assert.ok(f.calls[0] instanceof Api.messages.GetDiscussionMessage);
    if (['protected','forbidden','wait'].includes(mode)) {
      assert.equal(f.calls.length,1,mode);
      assert.equal(f.state.cursor,100,mode);
      assert.equal(f.saved.length,0);
    } else {
      assert.equal(f.calls.some(rpc => rpc instanceof Api.channels.GetFullChannel),mode !== 'confirmed',mode);
      assert.equal(f.calls.some(rpc => rpc instanceof Api.channels.GetMessages),mode !== 'confirmed',mode);
      assert.equal(f.state.cursor,101,mode);
      assert.deepEqual(f.saved.map(m => m.id),[101]);
    }
  }
});

test('038 an empty guest poll saves only the association lookup, never the cursor or a positive proof', async () => {
  const history = [root(5,15), reply(101,101,5)];
  const f = fixture(history);
  const probes = new Map();
  const scan = () => {
    const options = managed();
    options.sweep.probes = probes;
    return f.scan(options);
  };
  f.state.cursor = 100;
  await scan();
  assert.equal(probes.size, 1);
  assert.equal(f.state.cursor, 101);
  f.calls.length = 0;
  await scan();
  assert.deepEqual(f.calls.map(rpc => rpc.className), ['messages.GetHistory']);
  assert.equal(f.state.cursor, 101);
  f.calls.length = 0;
  history.push(reply(102,102,5));
  await scan();
  assert.deepEqual(f.calls.map(rpc => rpc.className), ['messages.GetHistory','channels.GetFullChannel','channels.GetMessages']);
  assert.deepEqual(f.saved.map(m => m.id), [101,102]);
  probes.get(key.channelId).expires = Date.now();
  f.calls.length = 0;
  await scan();
  assert.ok(f.calls[0] instanceof Api.channels.GetFullChannel);
});

test('040 plain guest traffic saves a lookup without advancing history or hiding replies to older posts', async () => {
  const history = [root(5,15),root(6,16),reply(101,101,6)];
  const f = fixture(history);
  f.state.cursor = 100;
  const probes = new Map();
  const sampled = [];
  const scan = () => {
    const options = managed();
    options.sweep.probes = probes;
    return f.scan({...options,onSampled:(...args)=>sampled.push(args)});
  };
  await scan();
  const expiry = probes.get(key.channelId).expires;
  f.calls.length = 0;
  history.push(msg(102,102),msg(103,103));
  await scan();
  assert.deepEqual(f.calls.map(rpc=>rpc.className),['messages.GetHistory']);
  assert.deepEqual(sampled,[[key.groupId,101,103]]);
  assert.equal(f.state.cursor,101);
  assert.equal(probes.get(key.channelId).expires,expiry);
  history.push(reply(104,104,5));
  await scan();
  assert.ok(f.calls.some(rpc=>rpc instanceof Api.channels.GetFullChannel));
  assert.deepEqual(f.saved.map(row=>row.origin.postId),['16','15']);
  assert.equal(f.state.cursor,104);
});

test('038 a guest probe cannot publish after protection changes or swallow FloodWait', async () => {
  const history = [root(5,15), reply(101,101,5)];
  let restricted = false;
  const f = fixture(history, rpc => {
    if (restricted && rpc instanceof Api.channels.GetFullChannel) {
      return { fullChat: { id: channel.id, linkedChatId: group.id },
        chats: [channel,new Api.Channel({ id: group.id, megagroup: true, left: true, noforwards: true, accessHash: group.accessHash })] };
    }
  });
  f.state.cursor = 100;
  const probes = new Map();
  const options = () => {
    const extra = managed();
    extra.sweep.probes = probes;
    return extra;
  };
  await f.scan(options());
  const wait = Object.assign(Error('FLOOD_WAIT_45'), { seconds: 45 });
  await assert.rejects(f.scan({ ...options(), request: async () => { throw wait; } }), error => error === wait);
  assert.equal(probes.size, 0);
  assert.equal(f.state.cursor, 101);
  await f.scan(options());
  restricted = true;
  history.push(reply(102,102,5));
  await f.scan(options());
  assert.deepEqual(f.saved.map(m => m.id), [101]);
  assert.equal(probes.size, 0);
});

test('036 drains bounded local writes before a retry and replays the entire failed window', async () => {
  const width = discussionSchedule.localDeliveries;
  const ids = Array.from({length:20},(_,i)=>101+i);
  const f = fixture([root(5,15),...ids.map(id=>reply(id,id,5))]);
  f.state.cursor = 100;
  let pending=0, peak=0;
  const attempted=[];
  await assert.rejects(f.scan({ ...managed(), processMessage:async m=>{
    attempted.push(m.id);
    peak=Math.max(peak,++pending);
    try {
      if (m.id === 101) throw Error('commit failed');
      await new Promise(resolve=>setImmediate(resolve));
    } finally { pending--; }
  }}),/commit failed/);
  assert.equal(pending,0);
  assert.ok(peak<=width);
  assert.deepEqual(attempted,ids.slice(0,width));
  assert.equal(f.state.cursor,100);
  await f.scan(managed());
  assert.deepEqual(f.saved.map(m=>m.id),ids);
  assert.equal(f.state.cursor,120);
});

test('a verified contiguous head covers an ordinary turn with one history request and one write per reply', async () => {
  const f = fixture([root(5,15), reply(101,101,5), reply(102,102,5)]);
  f.state.cursor = 100;
  let hits = 0;
  assert.equal(await f.scan({ ...managed(), hinted: true, onCacheHit: () => hits++ }), false);
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetHistory).length, 1);
  assert.equal(hits, 1);
  assert.deepEqual(f.saved.map(row => row.id), [101,102]);
  assert.equal(f.state.cursor, 102);
  assert.equal(f.state.recent.top, 102);
});

test('a fast checkpoint, an interrupted write and a missing ID never authorize a jump in history', async () => {
  const history = [root(5,15), reply(101,101,5), reply(102,102,5), reply(103,103,5)];
  const f = fixture(history);
  f.state.cursor = 100;
  await f.scan({ ...managed(), recentOnly: true });
  assert.equal(f.state.cursor, 100);
  history.push(reply(104,104,5));
  await assert.rejects(f.scan({ ...managed(), hinted: true, processMessage: async () => { throw Error('write stopped'); } }),
    /write stopped/);
  assert.equal(f.state.cursor, 100);
  assert.equal(f.state.recent.top, 103);
  f.saved.length = 0;
  await f.scan({ ...managed(), hinted: true });
  assert.equal(f.state.cursor, 104);
  assert.deepEqual([...new Set(f.saved.map(m => m.id))].sort(), [101,102,103,104]);
});

test('an empty history page below the sampled head keeps a hold and retries the missing interval', async () => {
  const { BoundaryRegistry } = await import('../src/modules/matches/domain/boundary-registry.ts');
  let now = 0;
  const boundaries = new BoundaryRegistry('reader', [], undefined, () => now);
  const history = [root(5,15), reply(101,101,5), reply(102,102,5), reply(103,103,5)];
  const f = fixture(history);
  f.state.cursor = 100;
  const progress = new DiscussionProgress();
  const client = { getMessages: async (_, query) => {
    if (query.ids) return [history[0]];
    if (query.reverse) return [];
    return [history[3], history[1]];
  } };
  await f.scan({ ...managed(progress), client, hinted: true, boundaries });
  assert.deepEqual(f.saved.map(row => row.id), [101,103]);
  assert.equal(f.state.cursor, 100);
  assert.equal(progress.report(key.channelId).boundaryReason, 'empty_page');
  assert.equal(boundaries.nextDelay(), 300_000);
  now += 300_000;
  await f.scan({ ...managed(), boundaries });
  assert.equal(boundaries.nextDelay(), undefined);
  assert.equal(f.state.cursor, 103);
  assert.deepEqual([...new Set(f.saved.map(row => row.id))].sort(), [101,102,103]);
});

test('an empty reverse continuation preserves the durable gap for a restarted reader', async () => {
  const f = fixture([root(5,15), ...Array.from({ length: 250 }, (_, i) => reply(101+i,101+i,5))]);
  f.state.cursor = 100;
  const budget = new SweepBudget();
  budget.limitRecovery();
  await f.scan({ ...managed(), recentOnly: true, budget });
  const gap = { floor: 100, top: 350, before: 251 };
  assert.deepEqual(f.state.recent, gap);
  await f.scan({ ...managed(), recentOnly: true, client: { getMessages: async () => [] } });
  assert.deepEqual(f.state.recent, gap);
  await f.scan({ ...managed(), recentOnly: true });
  assert.equal(f.state.cursor, 100);
  assert.equal(f.state.recent.before, 0);
  assert.deepEqual([...new Set(f.saved.map(row => row.id))].sort((a,b) => a-b), Array.from({length:250}, (_,i) => 101+i));
});

test('recent comments arrive before a multi-page gap closes and cannot move the durable cursor', async () => {
  const history = [root(5, 15), ...Array.from({length: 351}, (_, i) => reply(100 + i, 100 + 60 * i, 5))];
  const f = fixture(history);
  const options = managed();
  const { progress } = options.sweep;
  assert.equal(await f.scan(options), true);
  assert.equal(f.state.cursor, 199);
  assert.equal(f.saved.length, 351);
  assert.equal(f.saved[199].id, 450);
  assert.equal(new Set(f.saved.map(m=>m.id)).size,351);
  assert.equal(progress.report(key.channelId).lagSeconds, 251 * 60);
  assert.equal(progress.allowance(key.channelId), 16);
  assert.equal(await f.scan(options), true);
  assert.equal(f.state.cursor, 299);
  assert.equal(progress.report(key.channelId).lagSeconds, 151 * 60);
  assert.equal(await f.scan(options), true);
  assert.equal(await f.scan(options), false);
  assert.equal(f.state.cursor, 450);
  assert.equal(progress.report(key.channelId).lagSeconds, 0);
  assert.equal(progress.allowance(key.channelId), 0);
  assert.equal(new Set(f.saved.map(row => row.id)).size, 351);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetFullChannel).length, 1);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetMessages).length, 1);
  assert.ok(!f.calls.some(r => r instanceof Api.messages.ReadDiscussion));
  await f.scan(managed(progress));
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetFullChannel).length, 2);
  assert.equal(progress.report(key.channelId).lagSeconds, 0);
});

test('failed recent delivery does not acknowledge a hole, retry reads the same newest window', async () => {
  const history = [root(5, 15), ...Array.from({length: 350}, (_, i) => reply(100 + i, 100 + i, 5))];
  const f = fixture(history);
  const options = managed();
  const { progress } = options.sweep;
  await assert.rejects(f.scan({ ...options, processMessage: async m => {
    if (m.id === 449) throw new Error('store failed');
  }}), /store failed/);
  assert.equal(f.state.cursor, 199);
  assert.equal(progress.report(key.channelId).lagSeconds, undefined);
  await f.scan(managed(progress));
  assert.equal(f.saved[0].id, 350);
  assert.equal(f.saved[99].id, 449);
  assert.equal(f.state.cursor, 299);
});

test('a wait on the recent window leaves the sequential cursor intact and stops further requests', async () => {
  const history = [root(5, 15), ...Array.from({length: 350}, (_, i) => reply(100 + i, 100 + i, 5))];
  const f = fixture(history, rpc => {
    if (rpc instanceof Api.messages.GetHistory && !rpc.offsetId && !rpc.offsetDate && !rpc.addOffset)
      throw { code: 420, errorMessage: 'FLOOD_WAIT_60' };
  });
  await assert.rejects(f.scan(managed()), { code: 420 });
  assert.equal(f.state.cursor, 199);
  assert.equal(f.saved.length, 100);
});

test('a recent-only checkpoint never acknowledges history and expires the cached channel link', async () => {
  const history = [root(5, 15), ...Array.from({length: 350}, (_, i) => reply(100 + i, 100 + i, 5))];
  const f = fixture(history);
  const options = managed();
  f.state.cursor = 199;
  options.sweep.progress.history(key.channelId, key.groupId, 199, 199, true);
  await f.scan({ ...options, recentOnly: true });
  assert.equal(f.state.cursor, 199);
  assert.deepEqual(f.saved.slice(0,100).map(m => m.id), Array.from({length: 100}, (_, i) => 350 + i));
  assert.deepEqual(f.saved.map(m=>m.id).sort((a,b)=>a-b), Array.from({length:250},(_,i)=>200+i));
  assert.equal(options.sweep.progress.report(key.channelId).lagSeconds, 250);
  options.sweep.links.get(key.channelId).expires = 0;
  await f.scan(options);
  assert.equal(f.state.cursor, 299);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetFullChannel).length, 2);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetMessages).length, 2);
});

test('persistent storage failure on a recent message still allows a contiguous older page', async () => {
  const f = fixture([root(5, 15), ...Array.from({length: 350}, (_, i) => reply(100 + i, 100 + i, 5))]);
  const options = managed();
  f.state.cursor = 199;
  options.sweep.progress.history(key.channelId, key.groupId, 199, 199, true);
  await assert.rejects(f.scan({ ...options, processMessage: async m => {
    if (m.id === 449) throw new Error('invalid recent row');
  }}), /invalid recent row/);
  assert.equal(f.state.cursor, 299);
  assert.equal(options.sweep.progress.report(key.channelId).recentCheckedAt, undefined);
});

test('the recent window and repeated pages enforce protection and the linked group pause', async () => {
  const restricted = Object.assign(root(6, 16), { noforwards: true });
  const f = fixture([root(5, 15), restricted,
    ...Array.from({length: 350}, (_, i) => reply(100 + i, 100 + i, i % 2 ? 5 : 6))]);
  const options = managed();
  await f.scan(options);
  assert.equal(f.saved.length, 175);
  assert.ok(f.saved.every(m => m.id % 2 === 1));
  const calls = f.calls.length;
  let active = true;
  await f.scan({...options, onLinkedGroup() { active = false; }, isActive: () => active});
  assert.equal(f.state.cursor, 199);
  assert.equal(f.calls.length, calls);
});

test('skips protected roots and ephemeral comments while advancing to permitted replies', async () => {
  const f = fixture([Object.assign(root(5, 15), { noforwards: true }), root(8, 99),
    reply(151, 100, 5), Object.assign(reply(152, 101, 8), { ttlPeriod: 10 }), reply(153, 102, 8)]);
  const blocked = [];
  await f.scan({ rememberRestrictedThread: origin => blocked.push(origin.rootId) });
  assert.deepEqual(f.saved.map(s => s.id), [153]);
  assert.deepEqual(blocked, ['5']);
  assert.equal(f.state.cursor, 153);
});

test('local discussion progress never sends Telegram read receipts', async () => {
  const f = fixture([root(5, 15), reply(151, 100, 5)]);
  await f.scan({ localProgress: true });
  assert.equal(f.state.cursor, 151);
  assert.ok(!f.calls.some(rpc => rpc instanceof Api.messages.ReadDiscussion));
});

test('reads new direct and nested comments on old posts in an unjoined linked group', async () => {
  const prior = Array.from({ length: 110 }, (_, n) => msg(11 + n, 80));
  const f = fixture([root(5, 15), root(8, 99), msg(10, 50), ...prior, reply(150, 98, 5),
    reply(151, 100, 5), reply(152, 101, 151, 5), reply(153, 102, 10), reply(154, 103, 8), msg(155, 105)]);
  await f.scan();
  assert.deepEqual(f.saved, [[151, '15', '5'], [152, '15', '5'], [154, '99', '8']].map(([id, postId, rootId]) => ({
    id, sender: 'Author', origin: { channelId: key.channelId, discussionChatId: key.groupId, postId, rootId, postDate: 29 },
  })));
  assert.equal(f.state.cursor, 155);
  assert.equal(f.calls.filter(rpc => rpc instanceof Api.channels.GetMessages).length, 1);
  const receipts = f.calls.filter(rpc => rpc instanceof Api.messages.ReadDiscussion);
  assert.deepEqual(receipts.map(r => [utils.getPeerId(r.peer), r.msgId, r.readMaxId]), [[key.groupId, 5, 152], [key.groupId, 8, 154]]);
  await f.scan();
  assert.equal(f.saved.length, 3);
});

test('advances at most one chronological page at a time even when the cursor ID was deleted', async () => {
  const f = fixture([root(5, 15), ...Array.from({ length: 110 }, (_, n) => reply(101 + n, 101, 5))]);
  f.state.cursor = 90;
  assert.equal(await f.scan(), true);
  assert.equal(f.state.cursor, 200);
  await f.scan();
  assert.deepEqual(f.saved.map(m => m.id), Array.from({ length: 110 }, (_, n) => 101 + n));
  assert.equal(f.state.cursor, 210);
});

test('failed writes and Telegram access, lookup, and receipt errors preserve the checkpoint', async () => {
  for (const failed of ['GetHistory', 'GetMessages', 'ReadDiscussion', 'write']) {
    const error = Object.assign(new Error('RPC failed'), { errorMessage: failed === 'GetHistory' ? 'CHANNEL_PRIVATE' : 'FLOOD_WAIT_60' });
    const old = Array.from({ length: 105 }, (_, n) => msg(n + 6, 70));
    const f = fixture([root(5, 15), ...old, reply(200, 101, 5)], rpc => {
      if (rpc.className.endsWith('.' + failed)) throw error;
    });
    f.state.cursor = 110;
    const extra = failed === 'write' ? { processMessage: async () => { throw error; } } : {};
    await assert.rejects(f.scan(extra), err => err === error);
    assert.equal(f.state.cursor, 110);
    if (failed !== 'ReadDiscussion') assert.ok(!f.calls.some(rpc => rpc instanceof Api.messages.ReadDiscussion));
    if (failed === 'GetHistory') {
      assert.deepEqual(f.calls.filter(rpc => rpc instanceof Api.messages.GetHistory).map(rpc => utils.getPeerId(rpc.peer)),
        [key.groupId, key.channelId]);
    }
  }
});

test('a minimal linked group uses channel posts while an explicit view ban ends the scan', async () => {
  for (const banned of [true, false]) {
    const error = Object.assign(new Error(), { errorMessage: 'CHANNEL_PRIVATE' });
    const linked = new Api.Channel({ id: group.id, megagroup: true, min: true,
      bannedRights: banned ? new Api.ChatBannedRights({ viewMessages: true }) : undefined });
    const f = fixture([], rpc => {
      if (rpc instanceof Api.channels.GetFullChannel) return new Api.messages.ChatFull({
        fullChat: new Api.ChannelFull({ id: channel.id, linkedChatId: group.id }), chats: [channel, linked], users: [],
      });
      if (rpc instanceof Api.messages.GetHistory) throw error;
    });
    if (banned) await f.scan();
    else await assert.rejects(f.scan(), err => err === error);
    assert.deepEqual(f.calls.filter(rpc => rpc instanceof Api.messages.GetHistory).map(rpc => utils.getPeerId(rpc.peer)),
      banned ? [] : [key.channelId]);
  }
});

test('reads an available post thread when Telegram withholds the linked group timeline', async () => {
  const post = new Api.Message({ peerId: utils.getPeer(channel), id: 15, date: 105, post: true, message: 'post',
    replies: new Api.MessageReplies({ comments: true, channelId: group.id, replies: 1, maxId: 100 }) });
  const f = fixture([], rpc => {
    if (rpc instanceof Api.messages.GetHistory) {
      if (utils.getPeerId(rpc.peer) === key.groupId) throw Object.assign(new Error(), { errorMessage: 'CHANNEL_PRIVATE' });
      return new Api.messages.Messages({ messages: [post], chats: [channel], users: [] });
    }
    if (rpc instanceof Api.messages.GetDiscussionMessage) {
      assert.equal(rpc.msgId, post.id);
      return new Api.messages.DiscussionMessage({ messages: [root(5, post.id)], chats: [group, channel], users: [] });
    }
    if (rpc instanceof Api.messages.GetReplies) {
      assert.equal(utils.getPeerId(rpc.peer), key.channelId);
      assert.equal(rpc.msgId, post.id);
      return new Api.messages.Messages({ messages: [reply(100, 106, 5)], chats: [group], users: [user] });
    }
  });
  const advances = [];
  let opens = 0;
  await f.scan({ store: { open: async () => { ++opens; return f.state; },
    threadCursors: async () => new Map(), advanceThread: async value => { advances.push(value); } } });
  assert.equal(opens, 1, 'the group fallback reuses the open cursor and rotation');
  assert.deepEqual(f.saved.map(({ id, origin }) => [id, origin]), [[100, {
    channelId: key.channelId, discussionChatId: key.groupId, postId: '15', rootId: '5', postDate: 105,
  }]]);
  assert.deepEqual(advances, [{ ...key, postId: 15, cursor: 100 }]);
  assert.equal(f.state.cursor, 0);
});

test('a Telegram read-receipt membership restriction for visitors allows collection to continue', async () => {
  const f = fixture([root(5, 15), reply(100, 101, 5)], rpc => {
    if (rpc instanceof Api.messages.ReadDiscussion) throw Object.assign(new Error(), { errorMessage: 'USER_NOT_PARTICIPANT' });
  });
  await f.scan();
  assert.equal(f.saved[0].id, 100);
  assert.equal(f.state.cursor, 100);
});

test('legacy forwards require Telegram to confirm the same root in the linked discussion group', async () => {
  for (const match of [true, false]) {
    const legacy = root(5, 15);
    legacy.fwdFrom.savedFromPeer = undefined;
    legacy.fwdFrom.savedFromMsgId = undefined;
    const f = fixture([legacy, reply(100, 101, 5)], rpc => {
      if (rpc instanceof Api.messages.GetDiscussionMessage) {
        assert.equal(utils.getPeerId(rpc.peer), key.channelId);
        assert.equal(rpc.msgId, 15);
        return new Api.messages.DiscussionMessage({ messages: [match ? legacy : msg(6, 35)], chats: [group], users: [] });
      }
    });
    await f.scan();
    assert.equal(f.calls.filter(rpc => rpc instanceof Api.messages.GetDiscussionMessage).length, 1);
    assert.equal(f.saved.length, match ? 1 : 0);
  }
});

test('a deleted post cannot block the next comment, while failed verification RPCs leave the checkpoint for retry', async () => {
  for (const reason of ['MSG_ID_INVALID', 'TOPIC_ID_INVALID', 'FLOOD_WAIT_61', 'offline']) {
    const error = reason === 'offline' ? new Error(reason) : Object.assign(new Error(), { errorMessage: reason });
    const legacy = root(5, 15);
    legacy.fwdFrom.savedFromPeer = undefined;
    legacy.fwdFrom.savedFromMsgId = undefined;
    const f = fixture([legacy, root(6, 16), reply(100, 101, 5), reply(101, 101, 6)], rpc => {
      if (rpc instanceof Api.messages.GetDiscussionMessage) throw error;
    });
    if (reason === 'MSG_ID_INVALID' || reason === 'TOPIC_ID_INVALID') {
      await f.scan();
      assert.deepEqual(f.saved.map(m => m.id), [101]);
      assert.equal(f.state.cursor, 101);
    } else {
      await assert.rejects(f.scan(), err => err === error);
      assert.equal(f.state.cursor, 0);
      assert.deepEqual(f.saved, []);
    }
  }
});

test('stopping after a successful write sends no receipt and leaves the page for replay', async () => {
  const f = fixture([root(5, 15), reply(100, 101, 5)]);
  let active = true;
  await f.scan({ isActive: () => active, processMessage: async () => { active = false; } });
  assert.equal(f.state.cursor, 0);
  assert.ok(!f.calls.some(rpc => rpc instanceof Api.messages.ReadDiscussion));
});

test('requires a joined, full broadcast channel with a discussion link', async () => {
  const f = fixture([]);
  for (const flags of [{ left: true }, { min: true }, { hasLink: false }, { broadcast: false }]) {
    await f.scan({ channel: new Api.Channel({ id: channel.id, accessHash: 10n, hasLink: true, broadcast: true, ...flags }) });
  }
  assert.deepEqual(f.calls, []);
});

test('a late verification failure cannot replay an earlier comment on the next sweep', async () => {
  const legacy = root(6, 16);
  legacy.fwdFrom.savedFromPeer = undefined;
  legacy.fwdFrom.savedFromMsgId = undefined;
  let offline = true;
  const f = fixture([root(5, 15), legacy, reply(100, 101, 5), reply(101, 102, 6)], rpc => {
    if (rpc instanceof Api.messages.GetDiscussionMessage) {
      if (offline) throw { code: 500, errorMessage: 'RPC_CALL_FAIL' };
      return new Api.messages.DiscussionMessage({ messages: [legacy], chats: [group], users: [] });
    }
  });
  const options = { localProgress: true, monitoringStartedAt: 100 };
  await assert.rejects(f.scan(options), { code: 500 });
  assert.equal(f.state.cursor, 0);
  offline = false;
  await f.scan(options);
  assert.deepEqual(f.saved.map(m => m.id), [100, 101]);
  assert.equal(f.state.cursor, 101);
});

test('stale linked history seeks again, preserving every reply in the first monitored second', async () => {
  for (const initial of [0, 12]) {
    let seeks = 0;
    const old = Array.from({length: 800}, (_, i) => msg(10 + i, 80));
    const f = fixture([root(5,15), ...old, reply(811,100,5), reply(815,100,5), reply(820,101,5)], rpc => {
      if (rpc instanceof Api.messages.GetHistory && rpc.offsetDate && ++seeks === 1 && !initial)
        return new Api.messages.Messages({messages:[],chats:[channel,group],users:[user]});
    });
    f.state.cursor = initial;
    await f.scan(managed());
    assert.equal(f.state.cursor,820);
    assert.deepEqual(f.saved.map(x=>x.id),[811,815,820]);
  }
});

test('a burst of 250 comments is complete before the old backlog drains', async () => {
  const f = fixture([root(5,15), ...Array.from({length: 1250}, (_,i)=>reply(100+i,100+i,5))]);
  const options = managed();
  f.state.cursor = 100;
  options.sweep.progress.history(key.channelId,key.groupId,100,100,true);
  options.sweep.progress.recent(key.channelId,key.groupId,1099,1099);
  options.sweep.progress.due = () => true;
  await f.scan(options);
  assert.equal(f.state.cursor,200);
  const fresh = f.saved.filter(x=>x.id>=1100);
  assert.equal(new Set(fresh.map(x=>x.id)).size,250);
});

test('resume a burst larger than the page budget while the head continues moving', async () => {
  const history = [root(5,15),...Array.from({length:1450},(_,i)=>reply(100+i,100+i,5))];
  const f = fixture(history);
  f.state.cursor = 100;
  f.state.recent = {floor:800,top:800,before:0};
  for(let i=0;i<7;i++) {
    const o = managed();
    o.sweep.progress.history(key.channelId,key.groupId,f.state.cursor,100,true);
    await f.scan({...o,recentOnly:true});
    if(i===0) assert.ok(f.state.recent.before>800);
    if(i<3) history.push(reply(1550+i,1550+i,5));
    assert.equal(f.state.cursor,100);
  }
  assert.equal(f.state.recent.before,0);
  assert.equal(f.state.recent.floor,1552);
  assert.equal(new Set(f.saved.map(m=>m.id)).size,752);
});

test('under pressure a checkpoint saves its gap and a restarted reader completes the reverse walk', async () => {
  const f = fixture([root(5, 15), ...Array.from({ length: 250 }, (_, i) => reply(101 + i, 101 + i, 5))]);
  f.state.cursor = 100;
  const budget = new SweepBudget();
  budget.limitRecovery();
  await f.scan({ ...managed(), recentOnly: true, budget });
  assert.equal(f.saved.length, 100);
  assert.equal(f.state.cursor, 100);
  assert.deepEqual(f.state.recent, { floor: 100, before: 251, top: 350 });
  await f.scan({ ...managed(), recentOnly: true, budget: new SweepBudget() });
  assert.equal(new Set(f.saved.map(row => row.id)).size, 250);
  assert.deepEqual(f.state.recent, { floor: 350, before: 0, top: 350 });
  assert.equal(f.state.cursor, 100);
});

test('a checkpoint reaching its request threshold finishes its page but defers the next one', async () => {
  const budget = new SweepBudget();
  for (let i = 0; i < 21; i++) budget.request(true, true);
  const f = fixture([root(5, 15), ...Array.from({ length: 250 }, (_, i) => reply(101 + i, 101 + i, 5))],
    () => { budget.request(true, true); });
  f.state.cursor = 100;
  await f.scan({ ...managed(), recentOnly: true, budget });
  assert.equal(f.saved.length, 100);
  assert.deepEqual(f.state.recent, { floor: 100, before: 251, top: 350 });
  assert.equal(budget.requests, 24);
});

test('a failed reverse continuation never acknowledges its gap', async () => {
  const history = [root(5,15),...Array.from({length:700},(_,i)=>reply(100+i,100+i,5))];
  const f = fixture(history);
  f.state.cursor = 100;
  const old = f.state.recent = {floor:550, top:550, before:0};
  const o = managed();
  o.sweep.progress.history(key.channelId,key.groupId,100,100,true);
  await assert.rejects(f.scan({...o,recentOnly:true,processMessage:async m=>{
    if(m.id===643) throw Error('write interrupted');
  }}),/write interrupted/);
  assert.deepEqual(f.state.recent,old);
  const next = managed();
  next.sweep.progress.history(key.channelId,key.groupId,100,100,true);
  await f.scan({...next,recentOnly:true});
  assert.equal(new Set(f.saved.map(m=>m.id)).size,249);
});

test('the first fast sample after a restart reads all 250 recent replies even with an old cursor',async()=>{
  const f=fixture([root(5,15), ...Array.from({length:1250},(_,i)=>reply(i+100,i+100,5))]);
  f.state.cursor=100;
  await f.scan(managed());
  const ids=new Set(f.saved.map(m=>m.id));
  for (let id=1100;id<=1349;id++) assert.ok(ids.has(id),'missing '+id);
  assert.equal(f.state.cursor,200);
  assert.ok(f.state.recent.before>f.state.cursor);
});

test('an unresolved date does not consume pre-monitoring pages on every sweep or starve fresh replies',async()=>{
  const f=fixture([root(5,15),...Array.from({length:700},(_,i)=>msg(100+i,50)),reply(830,102,5)],rpc=>{
    if(rpc instanceof Api.messages.GetHistory && (rpc.offsetDate || (rpc.offsetId && !rpc.addOffset)))
      return new Api.messages.Messages({messages:[],chats:[channel,group],users:[]});
  });
  f.state.cursor=99;
  const { BoundaryRegistry }=await import('../src/modules/matches/domain/boundary-registry.ts');
  const boundaries=new BoundaryRegistry('worker');
  for(let i=0;i<3;i++) await f.scan({...managed(),boundaries});
  assert.equal(f.state.cursor,99);
  assert.ok(f.saved.some(row=>row.id===830));
  assert.equal(f.calls.filter(r=>r instanceof Api.messages.GetHistory && r.addOffset<0).length,1);
});

test('foreign or unordered pages cannot commit across an unchecked interval',async()=>{
  for(const bad of [[msg(110,110,{peerId:utils.getPeer(channel)})],[msg(115,112),msg(113,111)]]) {
    const f=fixture([],rpc=>{
      if(rpc instanceof Api.messages.GetHistory)
        return new Api.messages.Messages({messages:[...bad].reverse(),chats:[channel,group],users:[]});
    });
    f.state.cursor=100;
    await f.scan({...managed(),client:{getMessages:async()=>bad}}).catch(()=>{});
    assert.equal(f.state.cursor,100);
  }
});

test('two overlapping bursts persist distinct open intervals and drain after restart', async()=>{
  const history=[root(5,15),...Array.from({length:1100},(_,i)=>reply(i+101,i+101,5))];
  const f=fixture(history);
  f.state.cursor=100;
  const sweep=async()=>{
    const o=managed();
    o.sweep.progress.history(key.channelId,key.groupId,100,100,true);
    await f.scan({...o,recentOnly:true});
  };
  await sweep();
  for(let i=1201;i<=1600;i++) history.push(reply(i,i,5));
  await sweep();
  assert.equal(f.state.recent.top,1600);
  assert.ok(f.state.recent.gaps.length);
  for(let i=0;i<8;i++) await sweep();
  assert.deepEqual(f.state.recent,{floor:1600,top:1600,before:0});
  assert.deepEqual(f.saved.map(m=>m.id).sort((a,b)=>a-b),history.slice(1).map(m=>m.id));
});

test('recovery and fresh comment reads have separate RPC budgets including nested lookups', async()=>{
  const f=fixture([root(5,15),...Array.from({length:800},(_,i)=>reply(i+101,i+101,5))]);
  f.state.cursor=100;
  const calls=[];

  const client={getMessages:async(p,q)=>{
    if(q.ids)return q.ids.map(id=>root(id,id+10));
    const start=q.reverse?q.minId+1:(q.offsetId??901)-100;
    const rows=Array.from({length:100},(_,i)=>reply(start+i,start+i,Math.floor(start/100)+1));
    return q.reverse?rows:rows.reverse();
  }};
  await f.scan({...managed(),client,forWork:kind=>({request:async fn=>{calls.push(kind);return fn()}})});
  assert.deepEqual(calls,['fresh','fresh','recovery','recovery','recovery','recovery']);
});

test('a valid anchor at the end of exactly one pre-window page resumes immediately',async()=>{
  const f=fixture([root(5,15),...Array.from({length:100},(_,i)=>msg(100+i,50)),reply(200,100,5)]);
  f.state.cursor=99;
  await f.scan(managed());
  assert.equal(f.state.cursor,200);
  assert.deepEqual(f.saved.map(r=>r.id),[200]);
});

test('legacy root verification ignores unrelated restrictions and keeps the cursor on lost group access', async () => {
  for (const denied of [false,true]) {
    const legacy = root(5,15);
    legacy.fwdFrom.savedFromPeer = undefined;
    legacy.fwdFrom.savedFromMsgId = undefined;
    const f = fixture([legacy,reply(100,101,5)], rpc => {
      if (rpc instanceof Api.messages.GetDiscussionMessage) {
        const peer = denied ? new Api.ChannelForbidden({id:group.id, accessHash:1n, title:'Blocked'})
          : new Api.Channel({id:998877n, noforwards:true});
        return new Api.messages.DiscussionMessage({messages:[legacy],chats:[peer,channel],users:[]});
      }
    });
    if (denied) await assert.rejects(f.scan(),{code:'PERMISSION_DENIED'});
    else await f.scan();
    assert.equal(f.saved.length,denied ? 0 : 1);
    assert.equal(f.state.cursor,denied ? 0 : 100);
  }
});
