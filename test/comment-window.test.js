import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { CommentWindow } from '../src/modules/matches/domain/comment-window.ts';
import { BoundaryRegistry } from '../src/modules/matches/domain/boundary-registry.ts';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { processGroupPage } from '../src/modules/matches/infrastructure/telegram/discussion-page.js';
import { scanDiscussionPosts } from '../src/modules/matches/infrastructure/telegram/discussion-posts.js';

const published = 1_780_000_000;
const deadline = published + 604800;
const channel = new Api.Channel({ id: 222n, broadcast: true, accessHash: 12n });
const group = new Api.Channel({ id: 333n, megagroup: true, accessHash: 13n });
const channelId = utils.getPeerId(channel), groupId = utils.getPeerId(group);
const peerId = utils.getPeer(group), fromId = utils.getPeer(channel);
const post = new Api.Message({ post: true, id: 8, date: published, peerId: fromId,
  replies: new Api.MessageReplies({ replies: 2, comments: true, channelId: group.id, maxId: 50 }) });
const root = new Api.Message({ id: 30, date: published, peerId, fromId,
  fwdFrom: new Api.MessageFwdHeader({ savedFromPeer: fromId, savedFromMsgId: 8,
    fromId: new Api.PeerChannel({channelId: 555n}), channelPost: 2, date: published - 900000 }) });
const reply = (id, date) => new Api.Message({ id, date, peerId, message: 'comment',
  replyTo: new Api.MessageReplyHeader({ replyToTopId: 30, replyToMsgId: 31 }) });

test('the publication second is included, the exact seven-day deadline is excluded even for delayed edits', t => {
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now * 1000);
  assert.ok(CommentWindow.accepts(published, published));
  assert.ok(CommentWindow.accepts(published, deadline - 1));
  assert.equal(CommentWindow.accepts(published, deadline), false);
  assert.equal(CommentWindow.accepts(published, published - 1), false);
  assert.equal(CommentWindow.accepts(undefined, deadline - 1), false);
  now++;
  assert.equal(CommentWindow.accepts(published, deadline - 1), false);
});

test('a repost uses the linked publication, cached nested replies and edits expire without becoming ordinary messages', async t => {
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now * 1000);
  const discussions = createDiscussionUpdates();
  const entry = { name: 'reader', userId: '1', discussions, verified: { promise: Promise.resolve(true) } };
  const received = [];
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async m => received.push(m.messageId) });
  assert.ok(discussions.postUpdated(post));
  await handler.processMessage(entry, reply(41, now), undefined, async () => root);
  now++;
  assert.equal(discussions.postUpdated(post), false);
  assert.deepEqual(discussions.hintedPosts(channel), []);
  await handler.receive(entry, { message: reply(42, now) });
  await handler.receive(entry, { message: reply(41, now - 1), edited: true });
  await handler.processMessage(entry, reply(43, now), undefined, async () => root, groupId, assert.fail);
  const ambiguous = reply(45, now);
  ambiguous.fromId = fromId;
  ambiguous.fwdFrom = new Api.MessageFwdHeader({ fromId, channelPost: 55, date: now });
  await handler.processMessage(entry, ambiguous, undefined, undefined, undefined, assert.fail);
  await handler.processMessage(entry, new Api.Message({ id: 44, peerId, date: published, message: 'ordinary' }));
  assert.deepEqual(received, ['41', '44']);
});

test('a malformed publication date leaves the root retryable and does not poison its cache', async t => {
  t.mock.method(Date, 'now', () => (deadline - 1) * 1000);
  const entry = { name: 'reader', userId: '1', discussions: createDiscussionUpdates() };
  const events = [];
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async m => events.push(m.messageId) });
  const invalid = new Api.Message({ ...root, date: 0 });
  await handler.processMessage(entry, reply(41, published), undefined, async () => invalid, undefined,
    async () => events.push('deferred'));
  await handler.processMessage(entry, reply(41, published), undefined, async () => root);
  assert.deepEqual(events, ['deferred', '41']);
});

test('expired discussion still advances a verified page and does not hide a newer post', async t => {
  t.mock.method(Date, 'now', () => deadline * 1000);
  const fresh = new Api.Message({ ...root, id: 33, date: published + 2,
    fwdFrom: new Api.MessageFwdHeader({ savedFromPeer: fromId, savedFromMsgId: 9, date: published + 2 }) });
  const comment = reply(50, deadline);
  comment.replyTo = new Api.MessageReplyHeader({ replyToMsgId: 33 });
  const delivered = [];
  const result = await processGroupPage({ channel, isActive: () => true, processMessage: async m => delivered.push(m.id) },
    { page: [root, fresh, reply(49, deadline), comment], peer: utils.getInputPeer(group), start: 1,
      after: 0, linked: { groupId, channelId } });
  assert.deepEqual(delivered, [50]);
  assert.deepEqual([...result.reads], [[33, 50]]);
  assert.equal(result.cursor, 50);
});

test('a thread expiring during verification needs no replies request or read receipt', async t => {
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now * 1000);
  await scanDiscussionPosts({ channel, groupId, userId: '1', monitoringStartedAt: 1, isActive: () => true,
    invoke: async rpc => {
      assert.ok(rpc instanceof Api.messages.GetDiscussionMessage);
      now++;
      return { messages: [root], chats: [group] };
    },
    request: run => run(), processMessage: assert.fail,
    client: { getMessages: async (_, query) => { assert.equal(query.replyTo, undefined); return [post]; } },
    store: { threadCursors: async () => new Map(), advanceThread: assert.fail },
  }, { cursor: 0, startedAt: 1, offsetId: 0 });
  assert.equal(now, deadline);
});

test('an invalid date cannot prove expiry or stop looking for older posts', async t => {
  t.mock.method(Date, 'now', () => deadline * 1000);
  const source = ['discussion',channelId,groupId,8].join(':');
  const boundaries = new BoundaryRegistry('reader', [{ source, cursor: 41, start: 1, attempt: 1,
    reason: 'empty_page', retryAt: 1, upper: 0 }]);
  const invalid = new Api.Message({ ...post, date: 1.5 });
  const calls = [];
  await scanDiscussionPosts({ channel, groupId, userId: '1', boundaries, monitoringStartedAt: 1,
    isActive: () => true, invoke: assert.fail, processMessage: assert.fail, request: run => run(),
    client: { getMessages: async (_, q) => { calls.push(q); return q.offsetId ? [] : [invalid]; } },
    store: { threadCursors: async () => new Map(), setRotation: async () => {}, advanceThread: assert.fail },
  }, { cursor: 0, startedAt: 1, offsetId: 7 });
  assert.equal(calls[1]?.offsetId, 7);
  assert.equal(boundaries.scope(source, 1, 41).paused?.attempt, 2);
});

test('expired held posts release their revision without requesting comments or moving a thread cursor', async t => {
  t.mock.method(Date, 'now', () => deadline * 1000);
  const source = ['discussion',channelId,groupId,8].join(':');
  const boundaries = new BoundaryRegistry('reader', [{ source, cursor: 41, start: 1, attempt: 1,
    reason: 'empty_page', retryAt: 1, upper: 0 }]);
  const calls = [];
  await scanDiscussionPosts({ channel, groupId, userId: '1', boundaries, monitoringStartedAt: 1,
    isActive: () => true, invoke: assert.fail, processMessage: assert.fail, request: run => run(),
    client: { getMessages: async (_, q) => { calls.push(q); return [post]; } },
    store: { threadCursors: async key => { assert.deepEqual(key.postIds, []); return new Map(); },
      setRotation: async key => assert.equal(key.offsetId, 0), advanceThread: assert.fail },
  }, { cursor: 0, startedAt: 1, offsetId: 12 });
  assert.equal(calls.length, 1);
  assert.deepEqual(boundaries.due(), []);
});
