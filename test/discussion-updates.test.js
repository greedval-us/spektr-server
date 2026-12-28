import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { createDiscussionResolver } from '../src/modules/matches/infrastructure/telegram/discussion-origin.js';
import { createCapturePolicy } from '../src/modules/capture/domain/policy.ts';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';

test.beforeEach(t => { t.mock.method(Date, 'now', () => 200_000); });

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
  const origin = { channelId: '-100333', discussionChatId: utils.getPeerId(peerId), postId: '3', rootId: '40', postDate: 20 };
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
  const post = new Api.Message({ id: 3, date: 20, post: true, peerId: channel, message: 'post body',
    replies: new Api.MessageReplies({ comments: true, channelId: group.channelId, replies: 2, maxId: 61 }) });
  assert.ok(updates.postUpdated(post));
  assert.ok(updates.postUpdated(post));
  assert.deepEqual(updates.hintedPosts(channel), [{ id: 3, date: 20, channelId: origin.channelId,
    groupId: origin.discussionChatId, maxId: 61, protectedSource: false }]);
  assert.deepEqual(updates.hintedPosts(group), []);
  updates.postUpdated(new Api.Message({ id: post.id, date: post.date, post: true, peerId: channel,
    replies: post.replies, message: 'private body', ttlPeriod: 60 }));
  assert.deepEqual(updates.hintedPosts(channel), []);
  assert.ok(updates.isProtectedSource(updates.liveOrigin(delivered)));
  updates.postUpdated(post);
  assert.equal(updates.isProtectedSource(updates.liveOrigin(delivered)), false);
});

test('discussion hints keep plain scalar values and forget posts with closed comments', () => {
  const updates = createDiscussionUpdates();
  const peerId = new Api.PeerChannel({ channelId: 333n });
  const replies = new Api.MessageReplies({ comments: true, channelId: 777n, replies: 5, maxId: 81 });
  const post = new Api.Message({ id: 10, date: 40, post: true, peerId, replies, message: 'large body',
    media: new Api.MessageMediaPhoto({}) });
  updates.postUpdated(post, 10);
  replies.maxId = 100;
  const [hint] = updates.hintedPosts(peerId);
  assert.equal(hint.maxId, 81);
  assert.equal(Object.values(hint).every(value => ['number', 'string', 'boolean'].includes(typeof value)), true);
  assert.ok(Object.isFrozen(hint));
  replies.comments = false;
  assert.equal(updates.postUpdated(post, 12), false);
  replies.comments = true;
  assert.equal(updates.postUpdated(post, 11), false);
  assert.deepEqual(updates.hintedPosts(peerId), []);
});
