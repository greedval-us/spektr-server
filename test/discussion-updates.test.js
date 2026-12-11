import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createDiscussionUpdates } from '../src/telegram/discussion-updates.js';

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
  assert.equal(updates.liveOrigin({ ...delivered, fwdFrom: {} }), undefined);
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
