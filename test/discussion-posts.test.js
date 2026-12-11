import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { scanDiscussionPosts } from '../src/telegram/discussion-posts.js';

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
    store: { open: async () => ({ cursor: 10, startedAt: 0 }), rotation: async () => 0,
      threadCursor: async () => 10, advanceThread: async ({ cursor }) => cursors.push(cursor) },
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
    open: async () => ({ cursor: 0, startedAt: 100 }), rotation: async () => offset,
    setRotation: async ({ offsetId }) => { offset = offsetId; },
    threadCursor: async ({ postId }) => cursors.get(postId) ?? 0,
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
      open: async () => ({ startedAt: 50, cursor: 90 }), rotation: async () => 10,
      threadCursor: async () => 90, advanceThread: row => writes.push(row), setRotation: row => writes.push(row),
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
