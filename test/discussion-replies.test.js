import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createAccountUpdates } from '../src/modules/sessions/infrastructure/telegram/account-updates.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { readUnreadPage } from '../src/modules/matches/infrastructure/telegram/unread-pages.js';
import { discussionSchedule } from '../src/config/telegram.js';

const chat = new Api.Channel({ id: 777n, accessHash: 7n, date: 10, megagroup: true, hasLink: true });
const group = utils.getPeer(chat);
const channel = new Api.PeerChannel({ channelId: 333n });
const user = new Api.PeerUser({ userId: 12n });
const groupId = utils.getPeerId(group);
const channelId = utils.getPeerId(channel);

function message(id, fields = {}) {
  const value = new Api.Message({ id, date: 60, peerId: group, fromId: user, message: 'match', ...fields });
  Object.defineProperty(value, 'chat', { value: chat });
  return value;
}

function root(fields) {
  return message(40, { fromId: channel,
    fwdFrom: new Api.MessageFwdHeader({ date: 59, savedFromPeer: channel, savedFromMsgId: 3 }), ...fields });
}

function reply(id = 61, fields) {
  return message(id, { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40, ...fields }) });
}

function fixture(load = async () => [root()]) {
  const blocked = new Set();
  const calls = [];
  const saved = [];
  const client = { async getMessages(peer, { ids }) {
    assert.equal(utils.getPeerId(peer), groupId);
    calls.push(ids);
    return load(ids);
  } };
  const entry = { name: 'reader', userId: '1', client, discussions: createDiscussionUpdates(),
    verified: { promise: Promise.resolve(true) } };
  const handler = createMessageHandler({ onMessage: m => saved.push(m), shouldRead: () => true, isStopping: () => false,
    canReadChat: (account, userId, id) => !blocked.has(id) });
  return { blocked, saved, calls, entry, handler, send: message => handler.receive(entry, { message }) };
}

test('cold and evicted threads apply a channel pause before collecting a group reply', async () => {
  const { blocked, calls, saved, entry, send } = fixture();
  blocked.add(channelId);
  await Promise.all([send(reply()), send(reply(63, { replyToTopId: 40, replyToMsgId: 61 }))]);
  assert.deepEqual(saved, []);
  assert.deepEqual(calls, [[40]]);
  blocked.clear();
  await send(reply(64));
  assert.equal(saved[0].details.discussion.commentUrl, 'https://t.me/c/333/3?comment=64');
  assert.equal(calls.length, 1);
  for (let i = 0; i < discussionSchedule.maxRecentThreads; i++) {
    entry.discussions.rememberThread({ discussionChatId: groupId, channelId, rootId: String(i + 100), postId: '3' });
  }
  blocked.add(channelId);
  await send(reply(65));
  assert.equal(saved.length, 1);
  assert.equal(calls.length, 2);
});

test('a paused group skips text, metadata and root requests', async () => {
  const { blocked, calls, saved, send } = fixture();
  blocked.add(groupId);
  const input = reply();
  let reads = 0;
  for (const key of ['message', 'entities', 'reactions']) {
    Object.defineProperty(input, key, { get() { reads++; } });
  }
  await send(input);
  assert.equal(reads, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(saved, []);
});

test('account listener applies the channel pause to a cold thread before reading its text', async () => {
  const { entry, calls } = fixture();
  const handlers = [];
  entry.client.addEventHandler = handler => handlers.push(handler);
  const saved = [];
  const updates = createAccountUpdates({
    discussionStore: {}, onMessage: m => saved.push(m),
    canReadChat: (name, userId, id) => !(name === entry.name && userId === entry.userId && id === channelId),
  }, { isStopping: () => false });
  updates.listen(entry);
  const input = reply();
  let reads = 0;
  Object.defineProperty(input, 'message', { get() { reads++; } });
  await handlers[0]({ message: input });
  assert.deepEqual(calls, [[40]]);
  assert.equal(reads, 0);
  assert.deepEqual(saved, []);
});

test('ordinary group replies, plain messages and forum topics remain ordinary messages', async () => {
  const { blocked, calls, saved, send } = fixture(async () => [message(40)]);
  blocked.add(channelId);
  await send(message(60));
  await send(reply());
  await send(reply(62));
  await send(reply(63, { forumTopic: true }));
  assert.deepEqual(calls, [[40]]);
  assert.deepEqual(saved.map(m => [m.messageId, m.details.discussion]), ['60', '61', '62', '63'].map(id => [id, undefined]));
});

test('a restricted root is never collected, even on later replies', async () => {
  const { calls, saved, send } = fixture(async () => [root({ noforwards: true })]);
  await send(reply());
  await send(reply(62));
  assert.deepEqual(calls, [[40]]);
  assert.deepEqual(saved, []);
});

test('attached channel restrictions override an otherwise verified root', async () => {
  const post = root();
  Object.defineProperty(post, 'sender', { value: new Api.Channel({ id: 333n, broadcast: true, noforwards: true }) });
  const { saved, send } = fixture(async () => [post]);
  await send(reply());
  assert.deepEqual(saved, []);
});

test('unavailable and ambiguous roots trigger a recheck instead of group capture', async () => {
  const legacy = root({ fwdFrom: new Api.MessageFwdHeader({ date: 50, fromId: channel, channelPost: 3 }) });
  const pending = [[], [legacy], [root()]];
  const { entry, saved, send } = fixture(async () => pending.shift());
  let wakes = 0;
  entry.reader = { wake() { wakes++; } };
  await send(reply());
  await send(reply(62));
  assert.equal(wakes, 2);
  assert.deepEqual(saved, []);
  await send(reply(63));
  assert.deepEqual(saved.map(m => m.messageId), ['63']);
});

test('a live burst reads each distinct root once in a single group request', async () => {
  const { blocked, calls, saved, send } = fixture(async () => [message(41), root()]);
  blocked.add(channelId);
  await Promise.all([send(reply()), send(reply(62, { replyToMsgId: 41 })), send(reply(63))]);
  assert.deepEqual(calls, [[40, 41]]);
  assert.deepEqual(saved.map(m => m.messageId), ['62']);
});

test('pausing in the dispatch queue or stopping in flight prevents later delivery', async () => {
  const queued = fixture();
  queued.entry.client.withDispatchCheck = (check, run) => {
    queued.blocked.add(groupId);
    check();
    return run();
  };
  await queued.send(reply());
  assert.deepEqual(queued.calls, []);
  assert.deepEqual(queued.saved, []);
  const closing = fixture(async () => {
    closing.entry.closing = true;
    return [root()];
  });
  await closing.send(reply());
  assert.deepEqual(closing.calls, [[40]]);
  assert.deepEqual(closing.saved, []);
});

test('group history checks linked origins together and uses ordinary roots already on the page', async () => {
  const { handler, entry, saved, blocked } = fixture();
  blocked.add(channelId);
  const batches = [];
  const client = { async getMessages(_, { ids }) {
    if (!ids) return [message(60), reply(), reply(62, { replyToMsgId: 41 }), reply(63, { replyToMsgId: 60 })];
    batches.push(ids);
    return [message(41), root()];
  } };
  const reads = [];
  await readUnreadPage({ entity: chat, cursor: 59, top: 63 }, {
    client, request: run => run(), check() {}, invoke: rpc => reads.push(rpc.maxId),
    processMessage: (...args) => handler.processMessage(entry, ...args),
  });
  assert.deepEqual(batches, [[40, 41]]);
  assert.deepEqual(saved.map(m => m.messageId), ['60', '62', '63']);
  assert.deepEqual(reads, [63]);
});
