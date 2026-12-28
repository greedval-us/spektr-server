import assert from 'node:assert/strict';
import test from 'node:test';
import { Api } from 'teleproto';
import { createDiscussionResolver } from '../src/modules/matches/infrastructure/telegram/discussion-origin.js';

const group = new Api.PeerChannel({ channelId: 2000000010n });
const channel = new Api.PeerChannel({ channelId: 2000000020n });
const other = new Api.PeerChannel({ channelId: 2000000030n });
const user = new Api.PeerUser({ userId: 1234n });
const groupId = '-1002000000010';
const channelId = '-1002000000020';
const origin = { channelId, postId: '12', discussionChatId: groupId, rootId: '54', postDate: 1700000000 };

function message(fields) {
  return new Api.Message({ id: 81, peerId: group, fromId: user, date: 1700000000, message: '', ...fields });
}

function reply(fields = {}) {
  return message({ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 54, ...fields }) });
}

function root(forward = {}, fields = {}) {
  return message({
    id: 54, fromId: channel,
    fwdFrom: new Api.MessageFwdHeader({
      date: 1700000000, fromId: channel, channelPost: 12,
      savedFromPeer: channel, savedFromMsgId: 12, ...forward,
    }),
    ...fields,
  });
}

test('direct and nested replies share the verified discussion root', async () => {
  const resolve = createDiscussionResolver();
  const loadRoot = async id => id === 54 ? root() : null;
  assert.deepEqual(await resolve({ message: reply({ replyToPeerId: group }), groupId, channelId, loadRoot }), origin);
  const nested = reply({ replyToTopId: 54, replyToMsgId: 71 });
  assert.deepEqual(await resolve({ message: nested, groupId, channelId, loadRoot: assert.fail }), origin);
});

test('the last forwarding source identifies the linked channel post even for reposted material', async () => {
  const loadRoot = async () => root({ fromId: other, channelPost: 903 });
  assert.deepEqual(await createDiscussionResolver()({ message: reply(), groupId, channelId, loadRoot }), origin);
});

test('an incomplete forward requires the channel RPC to identify that exact group root', async () => {
  const params = {
    message: reply(), groupId, channelId,
    loadRoot: async () => root({ savedFromPeer: undefined, savedFromMsgId: undefined }),
  };
  const resolve = createDiscussionResolver();
  assert.equal(await resolve({ ...params, verifyPost: async () => false }), null);
  assert.deepEqual(await resolve({ ...params, verifyPost: async (postId, rootId) => postId === 12 && rootId === 54 }), origin);
  assert.deepEqual(await resolve({ ...params, verifyPost: assert.fail, loadRoot: assert.fail }), origin);
});

test('the channel RPC cannot substitute for an unrelated sender, source or conflicting saved pair', async () => {
  for (const candidate of [
    root({ savedFromPeer: undefined, savedFromMsgId: undefined, fromId: other }),
    root({ savedFromPeer: undefined, savedFromMsgId: undefined }, { fromId: user }),
    root({ savedFromPeer: other }),
    root({ savedFromMsgId: undefined }),
  ]) {
    assert.equal(await createDiscussionResolver()({
      message: reply(), groupId, channelId, loadRoot: async () => candidate, verifyPost: assert.fail,
    }), null);
  }
});

test('user forwards, send-as forwards, wrong peers and incomplete roots cannot establish a discussion', async () => {
  const resolve = createDiscussionResolver();
  for (const candidate of [
    root({}, { fromId: user }),
    root({ savedFromPeer: undefined, savedFromMsgId: undefined }),
    root({ savedFromPeer: other }),
    root({ savedFromMsgId: undefined }),
    root({ savedFromMsgId: 0 }),
    root({ savedFromMsgId: 2147483648 }),
    root({ savedFromMsgId: '12' }),
    root({ imported: true }),
    root({}, { id: 57 }),
    root({}, { peerId: other }),
    message({ id: 54, fromId: channel, post: true }),
    new Api.MessageEmpty({ id: 54, peerId: group }),
    null,
  ]) {
    assert.equal(await resolve({ message: reply(), groupId, channelId, loadRoot: async () => candidate }), null);
  }
});

test('ordinary messages, forum topics, external replies and automatic forwards are not comments', async () => {
  const resolve = createDiscussionResolver();
  for (const input of [
    message({}),
    reply({ forumTopic: true, replyToTopId: 54 }),
    reply({ replyToPeerId: other }),
    reply({ replyToScheduled: true }),
    root({}, { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 30 }) }),
    message({ peerId: other, replyTo: new Api.MessageReplyHeader({ replyToMsgId: 54 }) }),
    message({ replyTo: new Api.MessageReplyStoryHeader({ peer: user, storyId: 54 }) }),
  ]) {
    assert.equal(await resolve({ message: input, groupId, channelId, loadRoot: assert.fail }), null);
  }
});

test('a failed or missing root is retried and positive cache entries are scoped to the linked pair', async () => {
  const resolve = createDiscussionResolver();
  const params = { message: reply(), groupId, channelId };
  await assert.rejects(resolve({ ...params, loadRoot: async () => { throw new Error('offline'); } }), /offline/);
  assert.equal(await resolve({ ...params, loadRoot: async () => null }), null);
  assert.deepEqual(await resolve({ ...params, loadRoot: async () => root() }), origin);
  assert.equal(await resolve({ ...params, channelId: '-1002000000030', loadRoot: async () => root() }), null);
});
