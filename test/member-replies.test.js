import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';
import { replyIds } from '../src/modules/matches/infrastructure/telegram/reply-check.ts';

test.beforeEach(t => { t.mock.method(Date, 'now', () => 200_000); });

function fixture(linked) {
  const group = new Api.Channel({ id: 777n, date: 10, accessHash: 7n, megagroup: true, hasLink: linked });
  const channel = new Api.Channel({ id: 333n, date: 10, accessHash: 3n, broadcast: true });
  const peerId = utils.getPeer(group);
  const chatId = utils.getPeerId(group);
  const channelId = utils.getPeerId(channel);
  const fromId = utils.getPeer(channel);
  const root = new Api.Message({ id: 40, date: 50, peerId, fromId,
    fwdFrom: new Api.MessageFwdHeader({ date: 50, fromId, channelPost: 3 }) });
  const saved = [], results = [], calls = [];
  const entry = { name: 'reader', userId: '7', discussions: createDiscussionUpdates() };
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async message => saved.push(message) });
  const due = Array.from({ length: 5 }, (_, i) => ({ chatId, messageId: 61+i, revision: String(i+10) }));
  Object.assign(due[4], { edited: true, editPts: 37 });
  due.push({ chatId, messageId: 65, revision: '9' });
  const options = { due, account: 'reader', userId: '7', snapshot: { startedAt: 10, visitors: [] },
    readable: new Map([[chatId,group],[channelId,channel]]), canRead: () => true,
    client: { getMessages: async (_, { ids }) => ids.flatMap(id => {
      if (id === 40 && linked) return [root];
      if (id < 61 || typeof id !== 'number') return [];
      return [new Api.Message({ id, peerId, date: 60, message: 'reply',
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40 }) })];
    }) },
    store: { deferred: { settle: async (_, row, result) => results.push(result) } },
    processMessage: (...args) => handler.processMessage(entry,...args),
    requestsFor: check => ({ request: fn => fn(), invoke: async rpc => {
      check();
      calls.push(rpc);
      if (rpc instanceof Api.channels.GetFullChannel) {
        return { fullChat: new Api.ChannelFull({ id: group.id, linkedChatId: linked ? channel.id : undefined }),
          chats: [group, channel] };
      }
      assert.ok(rpc instanceof Api.messages.GetDiscussionMessage);
      assert.equal(rpc.msgId,3);
      return { messages: [root], chats: [group,channel] };
    } }),
  };
  return { options, saved, results, calls, root, group, channelId };
}

test('five joined replies with a missing parent in a confirmed unlinked group are delivered once', async () => {
  const { options, saved, results, calls } = fixture(false);
  await retryReplies(options);
  assert.deepEqual(saved.map(m => m.messageId), ['61','62','63','64','65']);
  assert.ok(saved.every(m => !m.details.discussion));
  assert.equal(saved[4].details.editPts,37);
  assert.deepEqual(results,Array(5).fill(true));
  assert.equal(calls.length,1);
});

test('a legacy forward requires a single matching Telegram proof across all five replies', async () => {
  const { options, saved, results, calls } = fixture(true);
  await retryReplies(options);
  assert.equal(saved.length,5);
  assert.ok(saved.every(m => m.details.discussion.postId === '3'));
  assert.deepEqual(results,Array(5).fill(true));
  assert.equal(calls.filter(r => r instanceof Api.messages.GetDiscussionMessage).length,1);
});

test('a paused source and mismatched proof cannot authorize a legacy forward', async () => {
  const { options, saved, calls, channelId, results } = fixture(true);
  options.canRead = id => id !== channelId;
  await retryReplies(options);
  assert.equal(calls.length,0);
  options.canRead = () => true;
  options.requestsFor = () => ({ request: fn => fn(), invoke: async () => ({ messages: [
    new Api.Message({ id: 40, peerId: new Api.PeerChannel({ channelId: 999n }) })], chats: [] }) });
  await retryReplies(options);
  assert.deepEqual(saved,[]);
  assert.ok(results.every(result => result !== true));
});

test('a linked group, incomplete metadata or protected group never proves a missing parent ordinary', async () => {
  for (const mode of ['linked', 'wrong', 'protected', 'minimal']) {
    const { options, saved, results, group } = fixture(false);
    options.requestsFor = () => ({ request: fn => fn(), invoke: async () => ({
      fullChat: new Api.ChannelFull({ id: mode === 'wrong' ? 123n : group.id,
        linkedChatId: mode === 'linked' ? 333n : undefined }),
      chats: [new Api.Channel({ id: group.id, megagroup: true, hasLink: false,
        noforwards: mode === 'protected', min: mode === 'minimal' })],
    }) });
    await retryReplies(options);
    assert.deepEqual(saved,[]);
    assert.deepEqual(results,Array(5).fill('root_missing'));
  }
});

test('a shared context timeout postpones all five replies without consuming attempts', async () => {
  const { options, saved, results } = fixture(false);
  let calls = 0;
  options.requestsFor = () => ({ request: fn => fn(), invoke: async () => {
    calls++;
    throw new Error('TIMEOUT');
  } });
  await retryReplies(options);
  assert.equal(calls,1);
  assert.deepEqual(saved,[]);
  assert.deepEqual(results,Array(5).fill('transient'));
});

test('diagnostics distinguish the direct parent from a missing thread root and hide arbitrary error text', async () => {
  const { options } = fixture(false);
  const checks = [];
  options.due = options.due.slice(0,1);
  const fetch = options.client.getMessages;
  options.client.getMessages = async (...args) => {
    const rows = await fetch(...args);
    for (const message of rows) message.replyTo.replyToTopId = 30;
    return rows;
  };
  options.store.deferred.settle = async (_, row, reason, check) => checks.push({ reason, ...check });
  await retryReplies(options);
  assert.equal(checks[0].parentId,40);
  assert.equal(checks[0].rootId,30);
  assert.equal(checks[0].result,'thread_missing');
  options.client.getMessages = async () => { throw { errorMessage: 'CHANNEL_PRIVATE' }; };
  await retryReplies(options);
  assert.equal(checks[1].rpc,'CHANNEL_PRIVATE');
  assert.equal(checks[1].stage,'message');
  options.client.getMessages = async () => { throw { errorMessage: 'PRIVATE_TOKEN', message: 'secret text' }; };
  await retryReplies(options);
  assert.doesNotMatch(JSON.stringify(checks),/PRIVATE_TOKEN|secret text/);
});

test('diagnostics identify a Telegram discussion proof pointing to a different group', async () => {
  const { options } = fixture(true);
  const checks = [];
  options.store.deferred.settle = async (_, row, reason, check) => checks.push(check);
  options.requestsFor = () => ({ request: fn => fn(), invoke: async () => ({ messages: [
    new Api.Message({ id: 40, peerId: new Api.PeerChannel({ channelId: 999n }) })], chats: [] }) });
  await retryReplies(options);
  assert.equal(checks.length,5);
  assert.ok(checks.every(check => check.stage === 'discussion' && check.result === 'wrong_peer' && check.rootId === 40));
});

test('the final member retry recovers a missing nested root once and still verifies its channel', async () => {
  const { options, saved, results, root, calls } = fixture(true);
  for (const row of options.due) row.attempts = 7;
  const fetch = options.client.getMessages;
  let probes = 0;
  options.client.getMessages = async (peer, query) => {
    if (!query.ids) {
      probes++;
      assert.deepEqual(query, { offsetId: 41, limit: 1 });
      return [root];
    }
    if (query.ids.includes(40)) return [];
    const replies = await fetch(peer, query);
    for (const reply of replies) reply.replyTo = new Api.MessageReplyHeader({ replyToMsgId: 52, replyToTopId: 40 });
    return replies;
  };
  await retryReplies(options);
  assert.equal(probes, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(results, Array(5).fill(true));
  assert.equal(saved.length, 5);
  assert.ok(saved.every(m => m.details.discussion.rootId === '40'));
});

test('a history probe never accepts a different ID or peer and never runs on early attempts', async () => {
  const { options, saved, results, group } = fixture(true);
  let probes = 0;
  options.client.getMessages = async (_, query) => {
    if (query.ids) return [];
    probes++;
    return [new Api.Message({ id: 61, date: 60, peerId: new Api.PeerChannel({ channelId: 999n }) }),
      new Api.Message({ id: 60, date: 60, peerId: utils.getPeer(group) })];
  };
  await retryReplies(options);
  assert.equal(probes, 0);
  for (const row of options.due) row.attempts = 8;
  await retryReplies(options);
  assert.equal(probes, 1);
  assert.deepEqual(saved, []);
  assert.deepEqual(results, Array(10).fill('missing'));
});

test('an expired verified thread completes deferred edits without collecting or retrying', async t => {
  t.mock.method(Date, 'now', () => (50 + 604800) * 1000);
  const { options, saved, results } = fixture(true);
  await retryReplies(options);
  assert.deepEqual(saved, []);
  assert.deepEqual(results, Array(5).fill(true));
});

test('the final history read recovers a reply, then applies the usual origin checks', async () => {
  const { options, results, saved } = fixture(true);
  options.due = [{ ...options.due[0], attempts: 7 }];
  const fetch = options.client.getMessages;
  options.client.getMessages = async (peer, query) => {
    if (!query.ids) return fetch(peer, { ids: [61] });
    return query.ids.includes(61) ? [] : fetch(peer, query);
  };
  await retryReplies(options);
  assert.deepEqual(results, [true]);
  assert.equal(saved[0].details.discussion.postId, '3');
  assert.equal(Object.hasOwn(saved[0].details.discussion, 'postDate'), false);
});

test('a flood wait during a history supplement stops the batch immediately', async () => {
  const { options, results, saved } = fixture(true);
  options.due[0].attempts = 7;
  const flood = { errorMessage: 'FLOOD_WAIT_90' };
  options.client.getMessages = async (_, query) => {
    if (!query.ids) throw flood;
    return [];
  };
  await assert.rejects(retryReplies(options), error => error === flood);
  assert.deepEqual(results, []);
  assert.deepEqual(saved, []);
});

test('a timed out history supplement only delays missing messages in a shared batch', async () => {
  const { options, results, saved } = fixture(true);
  options.due[0].attempts = 7;
  const fetch = options.client.getMessages;
  options.client.getMessages = async (peer, query) => {
    if (!query.ids) throw Error('TIMEOUT');
    return (await fetch(peer, query)).filter(message => message.id !== 61);
  };
  await retryReplies(options);
  assert.deepEqual(results, ['transient', true, true, true, true]);
  assert.deepEqual(saved.map(m => m.messageId), ['62','63','64','65']);
});

test('a timed out root supplement preserves parents already recovered by Telegram', async () => {
  const { options, results, saved, root } = fixture(true);
  options.due[0].attempts = 7;
  const fetch = options.client.getMessages;
  options.client.getMessages = async (peer, query) => {
    if (!query.ids) throw Error('TIMEOUT');
    if (query.ids[0] instanceof Api.InputMessageReplyTo) return [root];
    if (query.ids.includes(40)) return [];
    const rows = await fetch(peer, query);
    rows[0].replyTo = new Api.MessageReplyHeader({ replyToMsgId: 39 });
    return rows;
  };
  await retryReplies(options);
  assert.deepEqual(results, ['transient', true, true, true, true]);
  assert.deepEqual(saved.map(m => m.messageId), ['62','63','64','65']);
});

test('history can recover both the original message and its shared root in one member sweep', async () => {
  const { options, saved, results, root, calls } = fixture(true);
  for (const row of options.due) row.attempts = 7;
  const fetch = options.client.getMessages;
  const probes = [];
  options.client.getMessages = async (peer, query) => {
    if (query.ids) return [];
    probes.push(query);
    return query.offsetId === 41 ? [root] : fetch(peer, { ids: [65,64,63,62,61] });
  };
  await retryReplies(options);
  assert.deepEqual(probes, [{ offsetId: 66, limit: 5 }, { offsetId: 41, limit: 1 }]);
  assert.deepEqual(results, Array(5).fill(true));
  assert.equal(calls.length, 1);
  assert.equal(saved.length, 5);
});

test('a sparse batch probes the first due window and postpones uncovered IDs without a failure', async () => {
  const { options, group } = fixture(true);
  const checks = [], probes = [];
  options.due = [101, 200, 201, 2147483647].map(messageId => ({ ...options.due[0], messageId, attempts: 7 }));
  options.failed = () => assert.fail('history budget is not a Telegram failure');
  options.store.deferred.settle = async (_, row, reason, check) => checks.push([row.messageId, reason, check.result]);
  options.client.getMessages = async (_, query) => {
    if (query.ids) return [];
    probes.push(query);
    return [new Api.Message({ id: 201, date: 60, peerId: utils.getPeer(group) })];
  };
  await retryReplies(options);
  assert.deepEqual(checks, [[101, 'missing', 'message_missing'], [200, 'missing', 'message_missing'],
    [201, 'transient', 'history_deferred'], [2147483647, 'transient', 'history_deferred']]);
  options.due = options.due.slice(2);
  await retryReplies(options);
  options.due = options.due.slice(1);
  await retryReplies(options);
  assert.deepEqual(probes, [{ offsetId: 201, limit: 100 }, { offsetId: 202, limit: 1 }, { limit: 1 }]);
  assert.equal(checks[4][1], true);
  assert.equal(checks[6][1], 'missing');
});

test('root probes follow the queue even when Telegram returns replies newest first', async () => {
  const { options, group, results, saved } = fixture(true);
  options.due = [101, 801, 802].map(messageId => ({ ...options.due[0], messageId, attempts: 8 }));
  const probes = [];
  options.client.getMessages = async (_, query) => {
    if (!query.ids) { probes.push(query); return []; }
    if (query.ids[0] !== 101) return [];
    return [802, 801, 101].map(id => new Api.Message({ id, date: 60, peerId: utils.getPeer(group),
      replyTo: new Api.MessageReplyHeader({ replyToMsgId: id === 101 ? 40 : 700 }) }));
  };
  await retryReplies(options);
  assert.deepEqual(results, ['root_missing', 'transient', 'transient']);
  assert.deepEqual(probes, [{ offsetId: 41, limit: 1 }]);
  assert.deepEqual(saved, []);
});

test('ordinary messages, forum topics and cross-chat quotes never share a discussion retry key', () => {
  const peerId = new Api.PeerChannel({ channelId: 777n });
  const ids = header => replyIds(new Api.Message({ id: 61, peerId, date: 60,
    ...(header && { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40, ...header }) }) }));
  assert.deepEqual(ids(), {});
  assert.deepEqual(ids({ forumTopic: true }), {});
  assert.deepEqual(ids({ replyToScheduled: true }), {});
  assert.deepEqual(ids({ replyToPeerId: new Api.PeerChannel({ channelId: 888n }) }), {});
  assert.deepEqual(ids({ replyToMsgId: 61 }), {});
  assert.deepEqual(ids({ replyToTopId: 25 }), { parentId: 40, rootId: 25 });
});

test('a stale, mismatched or protected member cannot trigger a history request', async () => {
  for (const blocked of [{ id: 999n }, { left: true }, { min: true }, { noforwards: true },
    { bannedRights: { viewMessages: true } }]) {
    const { options, group, saved, results } = fixture(true);
    Object.assign(group, blocked);
    options.due = [{ ...options.due[0], attempts: 8 }];
    let reads = 0;
    options.client.getMessages = async () => { reads++; return []; };
    await retryReplies(options);
    assert.equal(reads, 0);
    assert.deepEqual(results, ['access']);
    assert.deepEqual(saved, []);
  }
});

test('a pause during a supplemental history read keeps the marker and stops further lookups', async () => {
  const { options, group, saved, results, calls } = fixture(true);
  options.due = [{ ...options.due[0], attempts: 8 }];
  let active = true;
  options.canRead = () => active;
  options.client.getMessages = async (_, query) => {
    if (query.ids) return [];
    active = false;
    return [new Api.Message({ id: 61, date: 60, peerId: utils.getPeer(group) })];
  };
  await retryReplies(options);
  assert.deepEqual(results, [null]);
  assert.deepEqual(calls, []);
  assert.deepEqual(saved, []);
});

test('history does not expand a mixed batch into TTL, protected or foreign message threads', async () => {
  const { options, group, saved, results, root } = fixture(true);
  for (const row of options.due) row.attempts = 7;
  const make = (id, extra) => new Api.Message({ id, date: 60, peerId: utils.getPeer(group),
    replyTo: new Api.MessageReplyHeader({ replyToMsgId: id - 21 }), ...extra });
  const foreign = make(64);
  Object.defineProperty(foreign, 'chat', { value: new Api.Channel({ id: 999n }) });
  const requests = [];
  options.client.getMessages = async (_, query) => {
    requests.push(query);
    if (!query.ids) return [make(65, { media: new Api.MessageMediaPhoto({ ttlSeconds: 5 }) }),
      foreign, make(63, { noforwards: true }), make(62, { ttlPeriod: 5 }), make(61)];
    return query.ids.includes(40) ? [root] : [];
  };
  await retryReplies(options);
  assert.deepEqual(requests, [{ ids: [61,62,63,64,65] }, { limit: 5, offsetId: 66 }, { ids: [40] }]);
  assert.deepEqual(saved.map(m => m.messageId), ['61']);
  assert.equal(results[3], 'missing');
});

test('an empty Telegram root does not suppress shared direct-parent recovery', async () => {
  const { options, saved, results, root } = fixture(true);
  const fetch = options.client.getMessages;
  const lookups = [];
  options.client.getMessages = async (peer, query) => {
    if (query.ids.includes(40)) return [new Api.MessageEmpty({ id: 40 })];
    if (query.ids[0] instanceof Api.InputMessageReplyTo) {
      lookups.push(query.ids.map(input => input.id));
      return [root];
    }
    return fetch(peer, query);
  };
  await retryReplies(options);
  assert.deepEqual(lookups, [[61]]);
  assert.deepEqual(results, Array(5).fill(true));
  assert.equal(saved.length, 5);
});

test('temporary channel denial cannot permanently archive a reply, but protected content stays excluded', async () => {
  for (const mode of ['forbidden','denied','protected','ttl']) {
    const { options, root, results, saved } = fixture(true);
    const chat = mode==='forbidden' ? new Api.ChannelForbidden({ id:333n,accessHash:3n,title:'Unavailable' })
      : new Api.Channel({ id:333n,broadcast:true,noforwards:mode==='protected',
        bannedRights:mode==='denied' ? new Api.ChatBannedRights({viewMessages:true,untilDate:0}) : undefined });
    options.requestsFor = () => ({request:fn=>fn(),invoke:async()=>({
      chats:[chat], messages:[new Api.Message({peerId:root.peerId,id:root.id,ttlPeriod:mode==='ttl'?60:undefined})],
    })});
    await retryReplies(options);
    assert.deepEqual(saved,[]);
    const outcome = ['protected','ttl'].includes(mode) ? 'root_restricted' : 'access';
    assert.deepEqual(results,Array(5).fill(outcome),mode);
  }
});

test('fresh Telegram restrictions stop a member batch before a marker is consumed or another RPC is made', async () => {
  for (const mode of ['left', 'forbidden', 'banned', 'history']) {
    const { options, group, saved, results } = fixture(true);
    options.due = [{ ...options.due[0], attempts: 7 }];
    const chat = mode === 'forbidden' ? new Api.ChannelForbidden({ id:group.id,accessHash:7n,title:'Unavailable' })
      : new Api.Channel({ id:group.id, megagroup:true, left:mode!=='banned',
        bannedRights:mode==='banned' ? new Api.ChatBannedRights({ viewMessages:true, untilDate:0 }) : undefined });
    const message = new Api.Message({ id:61, date:60, peerId:utils.getPeer(group) });
    Object.defineProperty(message, 'chat', { value:chat });
    let calls = 0;
    options.client.getMessages = async (_,query) => {
      calls++;
      return mode === 'history' && query.ids ? [] : [message];
    };
    await retryReplies(options);
    assert.deepEqual(saved,[],mode);
    assert.deepEqual(results,['access'],mode);
    assert.equal(calls,mode === 'history' ? 2 : 1,mode);
  }
});

test('replacement of the readable member during a lookup invalidates that page and its pending delivery', async () => {
  const { options, group, saved, results } = fixture(true);
  options.due = options.due.slice(0,2);
  let calls = 0;
  options.client.getMessages = async (_,query) => {
    if (++calls === 1) options.readable.set(utils.getPeerId(group),
      new Api.Channel({ id:group.id, date:10, accessHash:8n, megagroup:true }));
    return query.ids.map(id => new Api.Message({ id, date:60, peerId:utils.getPeer(group) }));
  };
  await retryReplies(options);
  assert.equal(calls,2);
  assert.deepEqual(results,[null,true]);
  assert.deepEqual(saved.map(m => m.messageId),['62']);
});

test('a discussion proof checks current source membership and ignores restrictions of unrelated chats', async () => {
  for (const mode of ['unrelated','departed','revoked']) {
    const { options, saved, results, root, group, channelId } = fixture(true);
    options.due = options.due.slice(0,1);
    options.requestsFor = () => ({ request:fn=>fn(),invoke:async()=>{
      if (mode === 'revoked') options.readable.delete(channelId);
      const source = new Api.Channel({ id:333n,broadcast:true,left:mode==='departed' });
      const unrelated = new Api.Channel({ id:999n,noforwards:true });
      return { messages:[root], chats:[group,source,...(mode==='unrelated' ? [unrelated] : [])] };
    } });
    await retryReplies(options);
    assert.deepEqual(results,[mode==='unrelated' ? true : mode==='revoked' ? null : 'access'],mode);
    assert.equal(saved.length,mode==='unrelated' ? 1 : 0,mode);
  }
});

test('a forbidden channel sender cannot trigger a legacy verification using stale member metadata', async () => {
  const { options, root, calls, results, saved } = fixture(true);
  Object.defineProperty(root, 'sender', { value:new Api.ChannelForbidden({ id:333n, accessHash:3n, title:'Unavailable' }) });
  await retryReplies(options);
  assert.deepEqual(calls,[]);
  assert.deepEqual(results,Array(5).fill('access'));
  assert.deepEqual(saved,[]);
});
