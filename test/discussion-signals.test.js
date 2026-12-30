import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createAccountUpdates } from '../src/modules/sessions/infrastructure/telegram/account-updates.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { unreadDialogs } from '../src/modules/matches/infrastructure/telegram/unread-dialogs.js';

test.beforeEach(t => { t.mock.method(Date, 'now', () => 200_000); });

const channel = new Api.Channel({ id: 333n, broadcast: true, hasLink: true, accessHash: 1n, date: 10 });
const other = new Api.Channel({ id: 444n, broadcast: true, hasLink: true, accessHash: 2n, date: 10 });
const group = new Api.Channel({ id: 777n, megagroup: true, hasLink: true, accessHash: 3n, date: 20 });
const channelId = utils.getPeerId(channel), groupId = utils.getPeerId(group);

function post(count, maxId, entity = channel, fields = {}) {
  return new Api.Message({ peerId: utils.getPeer(entity), post: true, id: 3, date: 60,
    message: 'not retained', replies: new Api.MessageReplies({ comments: true, channelId: group.id, replies: count, maxId }), ...fields });
}

function batch(messages, chats = [channel, other], allowed = () => true) {
  const requests = [];
  const dialogs = chats.map(chat => new Api.Dialog({ peer: utils.getPeer(chat), topMessage: 3, readInboxMaxId: 3, unreadCount: 0 }));
  return unreadDialogs(async request => {
    requests.push(request.className);
    assert.deepEqual(requests, ['messages.GetDialogs']);
    return new Api.messages.Dialogs({ messages, dialogs, chats, users: [] });
  }, true, allowed);
}

test('one dialog batch detects first, replaced and unnumbered replies without joining the group or misattributing equal post IDs', async () => {
  const updates = createDiscussionUpdates();
  const observe = async (count, max) => updates.observeDialogs(await batch([post(count, max), post(7, 120, other)]));
  await observe(0);
  assert.equal(updates.changed.size, 0);
  for (const [count, max] of [[1, 61], [1, 65], [2, undefined]]) {
    await observe(count, max);
    assert.deepEqual([...updates.changed], [channelId]);
    updates.changed.clear();
    await observe(count, max);
    assert.equal(updates.changed.size, 0);
  }
  const dialogs = await batch([post(3, 70)]);
  assert.deepEqual(dialogs.discussionHeads.get(channelId), { id: 3, date: 60, count: 3, maxId: 70, groupId });
  dialogs.discussions.delete(channelId);
  updates.observeDialogs(dialogs);
  assert.equal(updates.changed.size, 0);
});

test('040 service messages and posts without comments cannot be used as thread IDs or hide ordinary history', async () => {
  for (const top of [
    new Api.MessageService({peerId:utils.getPeer(channel),id:3,date:60}),
    post(0,undefined,channel,{replies:undefined}),
  ]) {
    const dialogs = await batch([top]);
    assert.ok(dialogs.discussions.has(channelId));
    assert.equal(dialogs.tops.get(channelId),3);
    assert.equal(dialogs.discussionTops.has(channelId),false);
  }
  assert.equal((await batch([post(0)])).discussionTops.get(channelId),3);
  assert.equal((await batch([])).discussionTops.get(channelId),3);
});

test('protected posts, paused or denied groups and missing top messages never supply a discussion signal', async () => {
  for (const dialogs of [
    await batch([post(2, 80, channel, { ttlPeriod: 60 })]),
    await batch([post(2, 80, channel, { replies: new Api.MessageReplies({ comments: true, channelId: 0n, replies: 2 }) })]),
    await batch([post(2, 80)], [channel], id => id !== groupId),
    await batch([post(2, 80)], [channel, new Api.ChannelForbidden({ id: group.id })]),
    await batch([post(2, 80)], [new Api.Channel({ id: channel.id, broadcast: true, hasLink: true, noforwards: true })]),
    await batch([post(2, 80, channel, { id: 4 })]),
  ]) assert.equal(dialogs.discussionHeads.size, 0);
});

function fixture() {
  const handlers = [], gaps = [], changes = [], wakes = [], notifications = [], paused = new Set();
  const entry = { name: 'account', userId: '1', idleChecks: { changed: id => changes.push(id) },
    health: { discussionNotification: id => notifications.push(id) },
    reader: { wake: () => wakes.push(true) }, client: {
      addEventHandler(handler, builder) { handlers.push({ handler, builder }); },
      updates: { on(name, callback) { assert.equal(name, 'gap'); gaps.push(callback); } },
    } };
  const account = createAccountUpdates({ unreadWaits: {}, discussionStore: {},
    canReadChat: (_name, _user, id) => !paused.has(id) }, { isStopping: () => false });
  account.listen(entry);
  return { updates: entry.discussions, changes, paused, wakes, notifications, gap: gaps[0], async send(event) {
    const { handler, builder } = handlers[1];
    await builder.resolve();
    assert.ok(await builder.filter(event));
    handler(event);
  } };
}

test('recovery, verified live replies and GetDialogs coalesce without undoing newer protection', async () => {
  const { updates, send, wakes, paused, notifications } = fixture();
  updates.observeDialogs(await batch([post(0)]));
  const recovered = new Api.UpdateNewMessage({ message: post(1, 61), pts: 0, ptsCount: 0 });
  await send(recovered);
  await send(recovered);
  assert.equal(wakes.length, 1);
  assert.ok(updates.changed.delete(channelId));
  updates.observeDialogs(await batch([post(1, 61)]));
  assert.equal(updates.changed.size, 0);
  const reply = id => {
    const message = new Api.Message({ peerId: utils.getPeer(group), date: 75, id,
      fromId: new Api.PeerUser({ userId: 1n }), replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40 }) });
    Object.defineProperty(message, 'chat', { value: group });
    return new Api.UpdateNewChannelMessage({ message, pts: id, ptsCount: 1 });
  };
  await send(reply(62));
  assert.equal(wakes.length, 1);
  updates.rememberThread({ channelId, discussionChatId: groupId, postId: '3', rootId: '40', postDate: 60 });
  await send(reply(61));
  await send(reply(62));
  await send(reply(62));
  assert.equal(wakes.length, 2);
  assert.ok(updates.changed.delete(channelId));
  paused.add(groupId);
  await send(reply(63));
  paused.clear();
  await send(new Api.UpdateEditChannelMessage({ message: post(3, 63, channel, { noforwards: true }), pts: 10 }));
  await send(recovered);
  await send(reply(64));
  assert.equal(wakes.length, 2);
  assert.deepEqual(notifications, [channelId, channelId]);
  assert.deepEqual(updates.hintedPosts(channel), []);
  assert.equal(updates.changed.size, 0);
});

test('two synthetic recovery updates with no PTS cannot remove an existing restriction', async () => {
  const { updates, send, wakes } = fixture();
  await send(new Api.UpdateNewMessage({ message: post(1, 61, channel, { noforwards: true }), pts: 0 }));
  await send(new Api.UpdateNewMessage({ message: post(1, 61), pts: 0 }));
  assert.deepEqual(updates.hintedPosts(channel), []);
  assert.equal(wakes.length, 0);
});

test('only incomplete, new Teleproto gaps wake the reader and the middleware chain continues', async () => {
  const { gap, changes, wakes, paused } = fixture();
  let next = 0;
  const emit = (pts, complete = false, channelId = group.id) =>
    gap({ channelId, previousPts: 10, pts, complete }, async () => { next++; });
  await emit(11, true);
  await emit(12);
  await emit(12);
  await emit(11);
  paused.add(groupId);
  await emit(14);
  await emit(18, false, null);
  assert.deepEqual(changes, [groupId]);
  assert.equal(wakes.length, 2);
  assert.equal(next, 6);
});

test('without a maximum reply ID, a recovered post and the corresponding dialog batch still signal only once', async () => {
  const { updates, send, wakes } = fixture();
  updates.observeDialogs(await batch([post(0)]));
  await send(new Api.UpdateNewMessage({ message: post(1), pts: 0 }));
  await send(new Api.UpdateNewChannelMessage({ message: post(1), pts: 50 }));
  assert.equal(wakes.length, 1);
  assert.ok(updates.changed.delete(channelId));
  updates.observeDialogs(await batch([post(1)]));
  assert.equal(updates.changed.size, 0);
  updates.observeDialogs(await batch([post(2)]));
  assert.deepEqual([...updates.changed], [channelId]);
});
