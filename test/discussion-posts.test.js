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
