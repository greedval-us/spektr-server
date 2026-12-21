import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { Conversation } from '../src/modules/matches/application/conversation.ts';
import { ConversationHistory } from '../src/modules/matches/infrastructure/telegram/conversation-history.ts';

const channel = new Api.Channel({ id: 721n, username: 'city_news', broadcast: true });
const group = new Api.Channel({ id: 333n, megagroup: true });
const channelId = utils.getPeerId(channel);
const chatId = utils.getPeerId(group);
const post = new Api.Message({ id: 41, peerId: utils.getPeer(channel), post: true,
  replies: new Api.MessageReplies({ comments: true, channelId: group.id, replies: 2 }) });
const root = new Api.Message({ id: 5, peerId: utils.getPeer(group) });
const reply = new Api.Message({ id: 77, peerId: utils.getPeer(group),
  replyTo: new Api.MessageReplyHeader({ replyToTopId: 5, replyToMsgId: 10 }) });
const origin = { account: 'source', userId: '50', chatId, anchor: 77, root: 5,
  discussion: { channelId, postId: '41', discussionChatId: chatId, rootId: '5' } };

function fixture(row = origin) {
  const reads = [];
  const peers = new Map([[channelId, channel], [chatId, group]]);
  const messages = new Map([[channelId, [post]], [chatId, [reply, root]]]);
  const client = {
    withDispatchCheck(check, run, priority) {
      assert.equal(priority, 'interactive');
      check();
      return run();
    },
    getEntity: peer => peers.get(utils.getPeerId(peer)),
    getMessages(peer, { ids }) {
      const key = utils.getPeerId(peer);
      reads.push([key, ids]);
      return messages.get(key);
    },
  };
  const history = new ConversationHistory((account, user) => {
    assert.deepEqual([account, user], ['source', '50']);
    return client;
  });
  const service = new Conversation(async id => id === '1' ? row : undefined, history);
  const resolve = kind => service.resolveLink({ id: '1', kind, url: 'https://t.me/obsolete/1', account: 'other' });
  return { reads, peers, messages, resolve, service, client };
}

test('uses the current channel name and checks the exact post independently of the comment', async () => {
  const { peers, messages, reads, resolve } = fixture();
  peers.delete(chatId);
  assert.deepEqual(await resolve('post'), { url: 'https://t.me/city_news/41' });
  assert.deepEqual(reads, [[channelId, [41]]]);
  await assert.rejects(resolve('comment'), { code: 'PERMISSION_DENIED' });
  messages.set(channelId, []);
  for (const kind of ['post', 'comment']) await assert.rejects(resolve(kind), { code: 'NOT_FOUND' });
});

test('verifies thread and comment together and never caches an earlier successful lookup', async () => {
  const { messages, reads, resolve } = fixture();
  assert.deepEqual(await resolve('comment'), { url: 'https://t.me/city_news/41?comment=77' });
  assert.deepEqual(reads, [[channelId, [41]], [chatId, [5, 77]]]);
  for (const rows of [[reply], [root], [root, new Api.MessageEmpty({ id: 77 })],
    [root, new Api.Message({ id: 77, peerId: utils.getPeer(group), replyTo: new Api.MessageReplyHeader({ replyToMsgId: 3 }) })],
    [root, new Api.Message({ id: 77, peerId: utils.getPeer(channel), replyTo: reply.replyTo })]]) {
    messages.set(chatId, rows);
    await assert.rejects(resolve('comment'), { code: 'NOT_FOUND' });
  }
  messages.set(channelId, [new Api.Message({ id: 41, peerId: utils.getPeer(channel), post: true })]);
  await assert.rejects(resolve('comment'), { code: 'NOT_FOUND' });
});

test('ordinary group links reject a missing, protected or different message and an inaccessible group', async () => {
  const { messages, resolve, client } = fixture({ ...origin, discussion: null, root: 0 });
  messages.set(chatId, [reply]);
  assert.deepEqual(await resolve('post'), { url: 'https://t.me/c/333/77' });
  for (const message of [root, new Api.Message({ id: 77, peerId: utils.getPeer(group), noforwards: true }),
    new Api.Message({ id: 77, peerId: utils.getPeer(channel) })]) {
    messages.set(chatId, [message]);
    await assert.rejects(resolve('post'), { code: 'NOT_FOUND' });
  }
  client.getEntity = () => { throw { errorMessage: 'CHANNEL_PRIVATE' }; };
  await assert.rejects(resolve('post'), { code: 'PERMISSION_DENIED' });
  client.getEntity = () => { throw Error('timeout'); };
  await assert.rejects(resolve('post'), /timeout/);
});

test('invalid requests and incomplete stored references fail before Telegram access', async () => {
  const { resolve, service, reads } = fixture({ ...origin, discussion: null });
  await assert.rejects(resolve('comment'), { code: 'NOT_FOUND' });
  await assert.rejects(resolve('other'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.resolveLink({ id: '2', kind: 'post' }), { code: 'NOT_FOUND' });
  assert.deepEqual(reads, []);
  for (const discussion of [{ ...origin.discussion, discussionChatId: '-100999' },
    { ...origin.discussion, postId: '7?comment=8' }]) {
    const invalid = fixture({ ...origin, discussion });
    await assert.rejects(invalid.resolve('post'), { code: 'NOT_FOUND' });
    assert.deepEqual(invalid.reads, []);
  }
});
