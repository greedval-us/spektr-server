import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createAccountUpdates } from '../src/modules/sessions/infrastructure/telegram/account-updates.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { readUnreadPage } from '../src/modules/matches/infrastructure/telegram/unread-pages.js';
import { discussionSchedule } from '../src/config/telegram.js';
import { WriteLoad } from '../src/modules/matches/application/write-load.ts';

test.beforeEach(t => { t.mock.method(Date, 'now', () => 200_000); });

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

test('a visible user message proves an ordinary thread only in its own account and group', async () => {
  const { calls, saved, send, entry } = fixture(async () => []);
  await send(message(40));
  await send(reply());
  await send(reply(62, { replyToMsgId: 61 }));
  assert.deepEqual(calls, []);
  assert.deepEqual(saved.map(m => [m.messageId, m.details.discussion]), ['40', '61', '62'].map(id => [id, undefined]));
  const other = fixture(async () => []);
  await other.send(reply());
  assert.deepEqual(other.calls, [[40]]);
  assert.deepEqual(other.saved, []);
  const anotherChat = new Api.PeerChannel({ channelId: 99n });
  const foreign = new Api.Message({ id: 61, peerId: anotherChat, replyTo: reply().replyTo });
  let loaded;
  await entry.discussions.resolveOrigin(foreign, utils.getPeerId(anotherChat), async id => { loaded = id; });
  assert.equal(loaded, 40);
});

test('channel posts, forum General, stories, scheduled and cross-chat replies need no discussion lookup', async () => {
  const { calls, saved, send } = fixture();
  const post = reply();
  post.post = true;
  const general = new Api.Message({ id: 62, date: 60, peerId: group, fromId: user, replyTo: reply().replyTo });
  Object.defineProperty(general, 'chat', { value: new Api.Channel({ id: chat.id, megagroup: true, forum: true }) });
  await send(post);
  await send(general);
  await send(message(63, { replyTo: new Api.MessageReplyStoryHeader({ peer: user, storyId: 40 }) }));
  await send(reply(64, { replyToScheduled: true }));
  await send(reply(65, { replyToPeerId: channel }));
  assert.deepEqual(calls, []);
  assert.deepEqual(saved.map(m => [m.messageId, m.details.discussion]),
    ['61', '62', '63', '64', '65'].map(id => [id, undefined]));
});

test('a known reply keeps its verified post on edits and nested replies without extending the original lifetime', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { calls, saved, send, handler, entry, blocked } = fixture(async () => calls.length === 1 ? [root()] : []);
  await send(reply());
  now = discussionSchedule.linkLifetimeMs - 1;
  await handler.receive(entry, { message: reply(), edited: true, editPts: 3 });
  await send(reply(62, { replyToMsgId: 61 }));
  blocked.add(channelId);
  await send(reply(63, { replyToMsgId: 61 }));
  blocked.clear();
  assert.deepEqual(calls, [[40]]);
  now++;
  await send(reply(64, { replyToMsgId: 61 }));
  await send(reply(65));
  assert.deepEqual(calls, [[40], [61], [40]]);
  assert.deepEqual(saved.map(m => [m.messageId, m.details.discussion.rootId]), [['61', '40'], ['61', '40'], ['62', '40']]);
  assert.ok(saved[1].liveEdit);
});

test('a restricted edit invalidates the root and all references through intermediate replies', async () => {
  const { calls, saved, send, handler, entry } = fixture(async () => calls.length === 1 ? [root()] : [reply()]);
  await send(reply());
  await handler.receive(entry, { message: root({ ttlPeriod: 30 }), edited: true });
  await send(reply(62, { replyToMsgId: 61 }));
  assert.deepEqual(calls, [[40], [61]]);
  assert.deepEqual(saved.map(item => item.messageId), ['61']);
});

test('an explicit thread ID cannot be replaced with a cached intermediate reply', async () => {
  const { calls, saved, send } = fixture(async () => calls.length === 1 ? [root()] : []);
  await send(reply());
  await send(reply(65, { replyToTopId: 61, replyToMsgId: 62 }));
  await send(reply(66, { replyToTopId: 40, replyToMsgId: undefined }));
  assert.deepEqual(calls, [[40], [61]]);
  assert.deepEqual(saved.map(item => item.messageId), ['61', '66']);
});

test('a protected edit cancels an outstanding recovery without cancelling independent threads', async () => {
  const { entry, handler, saved } = fixture();
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const load = async () => undefined;
  load.recover = () => { started.resolve(); return blocked.promise; };
  let deferred = 0;
  const pending = handler.processMessage(entry, reply(), undefined, load, undefined, async () => { deferred++; });
  await started.promise;
  const other = handler.processMessage(entry, reply(62, { replyToMsgId: 41 }), undefined, async () => root({ id: 41 }));
  await handler.receive(entry, { message: root({ noforwards: true }), edited: true });
  blocked.resolve(null);
  await Promise.all([pending, other]);
  assert.equal(deferred, 1);
  assert.deepEqual(saved.map(item => item.messageId), ['62']);
});

test('changing membership discards both previously verified and in-flight thread origins', async () => {
  const { entry, saved, handler, calls } = fixture(async () => []);
  const handlers = [];
  entry.client.addEventHandler = handler => handlers.push(handler);
  const updates = createAccountUpdates({ discussionStore: {} }, { isStopping: () => false });
  updates.listen(entry);
  updates.start(entry);
  await handler.processMessage(entry, reply(), undefined, async () => root());
  const gate = Promise.withResolvers();
  const pending = handler.processMessage(entry, reply(62, { replyToMsgId: 41 }), undefined, () => gate.promise);
  handlers.at(-1)(new Api.UpdateChannel({ channelId: channel.channelId }));
  gate.resolve(root({ id: 41 }));
  await pending;
  await handler.processMessage(entry, reply(63));
  await handler.processMessage(entry, reply(64, { replyToMsgId: 41 }));
  assert.deepEqual(calls, [[40], [41]]);
  assert.deepEqual(saved.map(item => item.messageId), ['61']);
});

test('missing provenance, protected anonymous admins and nested parents cannot prove ordinary group messages', async () => {
  for (const parent of [
    root({ fwdFrom: new Api.MessageFwdHeader({ date: 59, savedFromPeer: channel }) }),
    message(40, { fromId: group, noforwards: true }),
    message(40, { fromId: channel, ttlPeriod: 10 }),
    reply(40, { replyToMsgId: 35 }),
    root({ post: true }),
  ]) {
    const { saved, send, calls } = fixture(async () => [parent]);
    await send(reply());
    await send(reply(62));
    assert.deepEqual(calls, [[40], [40]]);
    assert.deepEqual(saved, []);
  }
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
  let priority;
  queued.entry.client.withDispatchCheck = (check, run, purpose) => {
    priority = purpose;
    queued.blocked.add(groupId);
    check();
    return run();
  };
  await queued.send(reply());
  assert.equal(priority, 'live');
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

test('a failed root lookup queues a live edit exactly once', async () => {
  const { entry } = fixture(async () => { throw Error('timeout'); });
  const queued = [];
  const handler = createMessageHandler({ onMessage: assert.fail, shouldRead: () => true, isStopping: () => false,
    deferred: { enqueue: async (...args) => queued.push(args) } });
  await handler.receive(entry, { message: reply(), edited: true });
  assert.deepEqual(queued, [['1', { chatId: groupId, messageId: 61, parentId: 40, rootId: 40, edited: true }]]);
});

test('a busy account leaves capacity for another account', async () => {
  const { entry, handler, saved } = fixture();
  const gate = Promise.withResolvers();
  const busy = { ...entry, verified: gate, reader: { wake() {} } };
  const work = Array.from({ length: 128 }, () => handler.receive(busy, { message: message(8) }));
  await handler.receive({ ...entry, reader: { wake() {} } }, { message: message(9) });
  gate.resolve(false);
  await Promise.all(work);
  assert.equal(saved.length, 1);
});

test('a burst before verification leaves excess new messages for the first history scan', async () => {
  const { entry } = fixture();
  const saved = [];
  entry.verified = Promise.withResolvers();
  const handler = createMessageHandler({ historyEnabled: true, shouldRead: () => true, isStopping: () => false,
    async onMessage(row) { saved.push(row.messageId); } });
  const jobs = Array.from({ length: 150 }, (_, i) => handler.receive(entry, { message: message(i + 1) }));
  entry.reader = { wake() {} };
  entry.verified.resolve(true);
  await Promise.all(jobs);
  assert.deepEqual(saved, Array.from({ length: 64 }, (_, i) => String(i + 1)));
});

test('a slow original cannot be overtaken by its own edit while other messages keep flowing', async () => {
  const { entry } = fixture();
  const gate = Promise.withResolvers();
  const saved = [];
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    async onMessage(row) {
      if (row.text === 'first') await gate.promise;
      saved.push(row.text);
    } });
  const original = handler.receive(entry, { message: message(71, { message: 'first' }) });
  const edit = handler.receive(entry, { message: message(71, { message: 'edited' }), edited: true, editPts: 22 });
  await handler.receive(entry, { message: message(72, { message: 'other' }) });
  assert.deepEqual(saved, ['other']);
  gate.resolve();
  await Promise.all([original, edit]);
  assert.deepEqual(saved, ['other', 'first', 'edited']);
});

test('write pressure bypasses live root lookups, retains edit coordinates and resumes normal processing', async () => {
  const { entry, calls, saved } = fixture();
  const queued = [];
  const pressure = new WriteLoad({ rows: 1 });
  let wakes = 0;
  entry.reader = { wake() { wakes++; } };
  const handler = createMessageHandler({ pressure, shouldRead: () => true, isStopping: () => false,
    onMessage: async row => saved.push(row),
    deferred: { enqueue: async (...args) => queued.push(args) } });
  pressure.admit(10);
  await handler.receive(entry, { message: reply() });
  await handler.receive(entry, { message: reply(62), edited: true, editPts: 90 });
  await handler.drain();
  assert.deepEqual(calls, []);
  assert.equal(wakes, 2);
  assert.deepEqual(queued, [['1', { chatId: groupId, messageId: 62, parentId: 40, rootId: 40, edited: true, editPts: 90 }]]);
  pressure.finish(1, 10, 12, true);
  await handler.receive(entry, { message: reply(63) });
  assert.deepEqual(saved.map(row => row.messageId), ['63']);
});

test('a live edit is journaled before its slow original completes and waits for commit before acknowledgement', async () => {
  const { entry } = fixture();
  const gate = Promise.withResolvers();
  const steps = [];
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    async onMessage(row) {
      if (!row.liveEdit) await gate.promise;
      steps.push(row.text);
    },
    deferred: { async beginEdit(id, item) {
      steps.push([id, item.editPts]);
      return { async finish(retry) { steps.push(retry); } };
    } } });
  const original = handler.receive(entry, { message: message(40) });
  const edited = handler.receive(entry, { message: message(40, { message: 'changed' }), edited: true, editPts: 18 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steps, [['1', 18]]);
  gate.resolve();
  await Promise.all([original, edited]);
  assert.deepEqual(steps, [['1', 18], 'match', 'changed', false]);
});

test('failed live capture releases the marker for recovery and restricted edits are never journaled', async t => {
  const { entry } = fixture();
  t.mock.method(console, 'error', () => {});
  const steps = [];
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    async onMessage() { throw Error('database offline'); },
    deferred: { async beginEdit(id, item) {
      steps.push(item.messageId);
      return { async finish(retry) { steps.push(retry); } };
    } } });
  await handler.receive(entry, { message: message(40), edited: true });
  await handler.receive(entry, { message: message(41, { ttlPeriod: 30 }), edited: true });
  await handler.receive(entry, { message: message(42, { noforwards: true }), edited: true });
  assert.deepEqual(steps, [40, true]);
});

test('a burst of edits releases Telegram events and waits for one shared write at shutdown', async () => {
  const { entry } = fixture();
  const persisted = Promise.withResolvers();
  const pressure = new WriteLoad({ rows: 1 });
  pressure.admit(0);
  let wakes = 0, highest = 0, released = 0;
  entry.reader = { wake() { wakes++; } };
  const handler = createMessageHandler({ pressure, shouldRead: () => true, isStopping: () => false,
    onMessage: assert.fail, deferred: { enqueue(user, edit) {
      highest = Math.max(highest, edit.editPts);
      return persisted.promise;
    } } });
  const jobs = Array.from({ length: 1000 }, (_, i) =>
    handler.receive(entry, { message: message(77), edited: true, editPts: i + 1 }).then(() => { released++; }));
  const drained = handler.drain();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(highest, 1000);
  assert.equal(released, 1000);
  assert.equal(wakes, 0);
  persisted.resolve();
  await Promise.all([...jobs, drained]);
  assert.equal(wakes, 1);
});

test('overload queues only edit coordinates, skips restricted content and drains pending writes', async () => {
  const { entry } = fixture();
  const writes = [], gate = Promise.withResolvers(), persisted = Promise.withResolvers();
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: () => gate.promise,
    deferred: { enqueue(user, item) { writes.push([user, item]); return persisted.promise; } } });
  entry.reader = { wake() {} };
  const jobs = Array.from({ length: 64 }, (_, i) => handler.receive(entry, { message: message(i + 1) }));
  jobs.push(handler.receive(entry, { message: message(100, { message: 'private', noforwards: true }), edited: true }),
    handler.receive(entry, { message: message(101, { message: 'updated' }), edited: true, editPts: 51 }));
  let drained = false;
  const drain = handler.drain().then(() => { drained = true; });
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [['1', { chatId: groupId, messageId: 101, edited: true, editPts: 51 }]]);
  assert.equal(drained, false);
  persisted.resolve();
  await Promise.all([...jobs, drain]);
  assert.equal(drained, true);
});

test('duplicate channel updates and disabled discussions do not wake the account reader', () => {
  const handlers = [];
  let wakes = 0, enabled = true;
  const entry = { name: 'reader', userId: '1', reader: { wake() { wakes++; } },
    client: { addEventHandler(fn) { handlers.push(fn); } } };
  const updates = createAccountUpdates({ discussionStore: {}, commentsEnabled: () => enabled },
    { isStopping: () => false });
  updates.listen(entry);
  const edit = pts => handlers[1](new Api.UpdateEditChannelMessage({ pts, ptsCount: 1,
    message: message(3, { post: true, peerId: channel, replies: new Api.MessageReplies({
      comments: true, channelId: chat.id, replies: 2, maxId: 61 }) }) }));
  edit(7);
  edit(7);
  assert.equal(wakes, 1);
  edit(8);
  edit(7);
  assert.equal(wakes, 2);
  enabled = false;
  edit(9);
  assert.equal(wakes, 2);
});

test('a paused chat cannot trigger full dialog scans under write pressure', async () => {
  const { entry } = fixture();
  entry.reader = { wake: assert.fail };
  const handler = createMessageHandler({ pressure: { paused: true }, shouldRead: () => true,
    isStopping: () => false, canReadChat: () => false, onMessage: assert.fail });
  await handler.receive(entry, { message: reply() });
});

test('temporary denial or mismatched channel metadata defers a verified-looking root without caching it', async () => {
  for (const sender of [
    new Api.ChannelForbidden({ id: 333n, accessHash: 1n }),
    new Api.Channel({ id: 333n, broadcast: true, bannedRights: new Api.ChatBannedRights({ viewMessages: true }) }),
    new Api.Channel({ id: 999n, broadcast: true }),
  ]) {
    const item = root();
    Object.defineProperty(item, 'sender', { value: sender });
    const { handler, entry, saved } = fixture();
    let deferred = 0;
    await handler.processMessage(entry, reply(), undefined, async () => item, undefined, async () => { deferred++; });
    assert.equal(deferred, 1);
    await handler.processMessage(entry, reply(62), undefined, async () => root());
    assert.deepEqual(saved.map(m => m.messageId), ['62']);
  }
});

test('confirming a sibling through the channel preserves earlier nested reply references', async () => {
  const { entry, handler, saved, calls, send } = fixture(async () => calls.length === 1 ? [root()] : []);
  await send(reply());
  const source = entry.discussions.liveOrigin(reply());
  await handler.processMessage(entry, reply(62), { ...source });
  await send(reply(63, { replyToMsgId: 61 }));
  assert.deepEqual(calls, [[40]]);
  assert.deepEqual(saved.map(m => m.messageId), ['61','62','63']);
});

test('a protected edit of the reply itself cancels delivery while its parent is in flight', async () => {
  const { entry, handler, saved } = fixture();
  const gate = Promise.withResolvers();
  const pending = handler.processMessage(entry, reply(), undefined, () => gate.promise);
  await handler.receive(entry, { message: Object.assign(reply(), { ttlPeriod: 10 }), edited: true });
  gate.resolve(root());
  await pending;
  await handler.processMessage(entry, reply(62), undefined, async () => root());
  assert.deepEqual(saved.map(m => m.messageId), ['62']);
});

test('cached reply delivery rechecks membership and root restrictions after awaiting classification', async () => {
  for (const change of ['membership','root']) {
    const { entry, handler, saved, send } = fixture();
    await send(reply());
    let deferred = 0;
    const pending = handler.processMessage(entry, reply(62), undefined, undefined, undefined, async () => { deferred++; });
    if (change === 'membership') entry.discussions.accessChanged();
    else await handler.receive(entry, { message: root({ noforwards: true }), edited: true });
    await pending;
    assert.equal(deferred,1);
    assert.deepEqual(saved.map(m => m.messageId), ['61']);
  }
});

test('a protected edit arriving before identity confirmation revokes the pending body only', async () => {
  const { entry, handler, saved } = fixture();
  entry.verified = Promise.withResolvers();
  const original = handler.receive(entry, { message: message(41) });
  const other = handler.receive(entry, { message: message(42) });
  await handler.receive(entry, { message: message(41, { noforwards: true }), edited: true });
  entry.verified.resolve(true);
  await Promise.all([original, other]);
  assert.deepEqual(saved.map(m => m.messageId), ['42']);
  await handler.receive(entry, { message: message(41), edited: true });
  assert.deepEqual(saved.map(m => m.messageId), ['42','41']);
});
