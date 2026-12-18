import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';

function fixture(linked) {
  const group = new Api.Channel({ id: 777n, date: 10, accessHash: 7n, megagroup: true, hasLink: linked });
  const channel = new Api.Channel({ id: 333n, date: 10, accessHash: 3n, broadcast: true });
  const peerId = utils.getPeer(group);
  const chatId = utils.getPeerId(group);
  const channelId = utils.getPeerId(channel);
  const fromId = utils.getPeer(channel);
  const root = new Api.Message({ id: 40, date: 50, peerId, fromId,
    fwdFrom: new Api.MessageFwdHeader({ date: 50, fromId, channelPost: 3 }) });
  const saved = [], results = [], calls = [];
  const entry = { name: 'reader', userId: '7', discussions: createDiscussionUpdates() };
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async message => saved.push(message) });
  const due = Array.from({ length: 5 }, (_, i) => ({ chatId, messageId: 61+i, revision: String(i+10) }));
  Object.assign(due[4], { edited: true, editPts: 37 });
  due.push({ chatId, messageId: 65, revision: '9' });
  const options = { due, account: 'reader', userId: '7', snapshot: { startedAt: 10, visitors: [] },
    readable: new Map([[chatId,group],[channelId,channel]]), canRead: () => true,
    client: { getMessages: async (_, { ids }) => ids.flatMap(id => {
      if (id === 40 && linked) return [root];
      if (id < 61 || typeof id !== 'number') return [];
      return [new Api.Message({ id, peerId, date: 60, message: 'reply',
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 40 }) })];
    }) },
    store: { deferred: { settle: async (_, row, result) => results.push(result) } },
    processMessage: (...args) => handler.processMessage(entry,...args),
    requestsFor: check => ({ request: fn => fn(), invoke: async rpc => {
      check();
      calls.push(rpc);
      if (rpc instanceof Api.channels.GetFullChannel) {
        return { fullChat: new Api.ChannelFull({ id: group.id, linkedChatId: linked ? channel.id : undefined }),
          chats: [group, channel] };
      }
      assert.ok(rpc instanceof Api.messages.GetDiscussionMessage);
      assert.equal(rpc.msgId,3);
      return { messages: [root], chats: [group,channel] };
    } }),
  };
  return { options, saved, results, calls, root, group, channelId };
}

test('five joined replies with a missing parent in a confirmed unlinked group are delivered once', async () => {
  const { options, saved, results, calls } = fixture(false);
  await retryReplies(options);
  assert.deepEqual(saved.map(m => m.messageId), ['61','62','63','64','65']);
  assert.ok(saved.every(m => !m.details.discussion));
  assert.equal(saved[4].details.editPts,37);
  assert.deepEqual(results,Array(5).fill(true));
  assert.equal(calls.length,1);
});

test('a legacy forward requires a single matching Telegram proof across all five replies', async () => {
  const { options, saved, results, calls } = fixture(true);
  await retryReplies(options);
  assert.equal(saved.length,5);
  assert.ok(saved.every(m => m.details.discussion.postId === '3'));
  assert.deepEqual(results,Array(5).fill(true));
  assert.equal(calls.filter(r => r instanceof Api.messages.GetDiscussionMessage).length,1);
});

test('a paused source and mismatched proof cannot authorize a legacy forward', async () => {
  const { options, saved, calls, channelId, results } = fixture(true);
  options.canRead = id => id !== channelId;
  await retryReplies(options);
  assert.equal(calls.length,0);
  options.canRead = () => true;
  options.requestsFor = () => ({ request: fn => fn(), invoke: async () => ({ messages: [
    new Api.Message({ id: 40, peerId: new Api.PeerChannel({ channelId: 999n }) })], chats: [] }) });
  await retryReplies(options);
  assert.deepEqual(saved,[]);
  assert.ok(results.every(result => result !== true));
});

test('a linked group, incomplete metadata or protected group never proves a missing parent ordinary', async () => {
  for (const mode of ['linked', 'wrong', 'protected', 'minimal']) {
    const { options, saved, results, group } = fixture(false);
    options.requestsFor = () => ({ request: fn => fn(), invoke: async () => ({
      fullChat: new Api.ChannelFull({ id: mode === 'wrong' ? 123n : group.id,
        linkedChatId: mode === 'linked' ? 333n : undefined }),
      chats: [new Api.Channel({ id: group.id, megagroup: true, hasLink: false,
        noforwards: mode === 'protected', min: mode === 'minimal' })],
    }) });
    await retryReplies(options);
    assert.deepEqual(saved,[]);
    assert.deepEqual(results,Array(5).fill('root_missing'));
  }
});

test('a shared context timeout postpones all five replies without consuming attempts', async () => {
  const { options, saved, results } = fixture(false);
  let calls = 0;
  options.requestsFor = () => ({ request: fn => fn(), invoke: async () => {
    calls++;
    throw new Error('TIMEOUT');
  } });
  await retryReplies(options);
  assert.equal(calls,1);
  assert.deepEqual(saved,[]);
  assert.deepEqual(results,Array(5).fill('transient'));
});

test('diagnostics distinguish the direct parent from a missing thread root and hide arbitrary error text', async () => {
  const { options } = fixture(false);
  const checks = [];
  options.due = options.due.slice(0,1);
  const fetch = options.client.getMessages;
  options.client.getMessages = async (...args) => {
    const rows = await fetch(...args);
    for (const message of rows) message.replyTo.replyToTopId = 30;
    return rows;
  };
  options.store.deferred.settle = async (_, row, reason, check) => checks.push({ reason, ...check });
  await retryReplies(options);
  assert.equal(checks[0].parentId,40);
  assert.equal(checks[0].rootId,30);
  assert.equal(checks[0].result,'thread_missing');
  options.client.getMessages = async () => { throw { errorMessage: 'CHANNEL_PRIVATE' }; };
  await retryReplies(options);
  assert.equal(checks[1].rpc,'CHANNEL_PRIVATE');
  assert.equal(checks[1].stage,'message');
  options.client.getMessages = async () => { throw { errorMessage: 'PRIVATE_TOKEN', message: 'secret text' }; };
  await retryReplies(options);
  assert.doesNotMatch(JSON.stringify(checks),/PRIVATE_TOKEN|secret text/);
});

test('diagnostics identify a Telegram discussion proof pointing to a different group', async () => {
  const { options } = fixture(true);
  const checks = [];
  options.store.deferred.settle = async (_, row, reason, check) => checks.push(check);
  options.requestsFor = () => ({ request: fn => fn(), invoke: async () => ({ messages: [
    new Api.Message({ id: 40, peerId: new Api.PeerChannel({ channelId: 999n }) })], chats: [] }) });
  await retryReplies(options);
  assert.equal(checks.length,5);
  assert.ok(checks.every(check => check.stage === 'discussion' && check.result === 'wrong_peer' && check.rootId === 40));
});
