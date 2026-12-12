import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { createDiscussionResolver } from '../src/modules/matches/infrastructure/telegram/discussion-origin.js';
import { createCapturePolicy } from '../src/modules/capture/domain/policy.ts';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';

test('a forwarded user reply respects the same channel pause in live and history delivery', async () => {
  const channel = new Api.PeerChannel({ channelId: 333n });
  const group = new Api.PeerChannel({ channelId: 777n });
  const channelId = utils.getPeerId(channel);
  const groupId = utils.getPeerId(group);
  const root = new Api.Message({ id: 40, peerId: group, fromId: channel, date: 100, message: 'root',
    fwdFrom: new Api.MessageFwdHeader({ date: 99, savedFromPeer: channel, savedFromMsgId: 3 }) });
  const reply = new Api.Message({ id: 61, date: 110, peerId: group, message: 'match',
    fromId: new Api.PeerUser({ userId: 5n }), replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40 }),
    fwdFrom: new Api.MessageFwdHeader({ date: 90, fromId: new Api.PeerUser({ userId: 6n }) }) });
  const origin = await createDiscussionResolver()({ message: reply, groupId, channelId, loadRoot: async () => root });
  assert.equal(origin.channelId, channelId);
  const discussions = createDiscussionUpdates();
  discussions.rememberThread(origin);
  const entry = { name: 'reader', userId: '1', discussions, verified: { promise: Promise.resolve(true) } };
  const saved = [];
  const collector = createMessageCollector({
    capture: createCapturePolicy([{ account: entry.name, userId: entry.userId, chatId: channelId, paused: true }]),
    loadRules: async () => [{ kind: 'phrase', value: 'match', priority: 1, collectionId: '1' }],
    saveMessage: async message => saved.push(message.messageId),
  });
  await collector.refreshRules();
  const handler = createMessageHandler({ onMessage: collector.receive, shouldRead: collector.hasRules, isStopping: () => false });
  await handler.processMessage(entry, reply, origin);
  await handler.receive(entry, { message: reply });
  assert.deepEqual(saved, []);
  assert.deepEqual(discussions.liveOrigin(reply), origin);
  const automatic = { ...reply, fromId: channel, fwdFrom: root.fwdFrom };
  assert.equal(discussions.liveOrigin(automatic), undefined);
  const ambiguous = new Api.Message({ ...reply, fromId: channel,
    fwdFrom: new Api.MessageFwdHeader({ date: 99, fromId: channel, channelPost: 3 }) });
  await handler.receive(entry, { message: ambiguous });
  assert.deepEqual(saved, []);
});

test('a cached origin does not grant access to earlier or inaccessible group messages', async () => {
  const discussions = createDiscussionUpdates();
  const entry = { name: 'reader', userId: '1', discussions, verified: { promise: Promise.resolve(true) } };
  const peerId = new Api.PeerChannel({ channelId: 777n });
  const origin = { channelId: '-100333', discussionChatId: utils.getPeerId(peerId), postId: '3', rootId: '40' };
  discussions.rememberThread(origin);
  const delivered = [];
  const handler = createMessageHandler({ onMessage: message => delivered.push(message.messageId),
    shouldRead: () => true, isStopping: () => false });
  for (const [id, flags] of [[61, { left: true }], [62, { date: 200 }], [63, {}], [64, { bannedRights: { viewMessages: true } }]]) {
    const message = new Api.Message({ id, date: 100, peerId, replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40 }) });
    const chat = new Api.Channel({ id: 777n, megagroup: true, date: 50, ...flags });
    Object.defineProperty(message, 'chat', { value: chat });
    await handler.receive(entry, { message });
    await handler.processMessage(entry, message);
  }
  assert.deepEqual(delivered, ['63', '63']);
});

test('live replies inherit their verified thread, and push hints are isolated by channel', () => {
  const updates = createDiscussionUpdates();
  const channel = new Api.PeerChannel({ channelId: 333n });
  const group = new Api.PeerChannel({ channelId: 777n });
  const origin = { channelId: utils.getPeerId(channel), discussionChatId: utils.getPeerId(group), postId: '3', rootId: '40' };
  const replyTo = new Api.MessageReplyHeader({ replyToMsgId: 52, replyToTopId: 40 });
  const delivered = { id: 61, peerId: group, replyTo };
  assert.equal(updates.liveOrigin(delivered), undefined);
  updates.rememberThread(origin);
  assert.deepEqual(updates.liveOrigin(delivered), origin);
  assert.equal(updates.liveOrigin({ ...delivered, peerId: channel }), undefined);
  assert.deepEqual(updates.liveOrigin({ ...delivered, fwdFrom: { imported: true } }), origin);
  const post = { id: 3, post: true, peerId: channel, replies: { comments: true } };
  assert.ok(updates.postUpdated(post));
  assert.ok(updates.postUpdated(post));
  assert.deepEqual(updates.hintedPosts(channel), [post]);
  assert.deepEqual(updates.hintedPosts(group), []);
  updates.postUpdated({ ...post, message: 'private body', ttlPeriod: 60 });
  assert.deepEqual(updates.hintedPosts(channel), []);
  assert.ok(updates.isProtectedSource(updates.liveOrigin(delivered)));
  updates.postUpdated(post);
  assert.equal(updates.isProtectedSource(updates.liveOrigin(delivered)), false);
});
