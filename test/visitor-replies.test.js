import test from 'node:test';
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { createDiscussionUpdates, pendingDiscussionCheck } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';

function fixture() {
  const chat = new Api.Channel({ id: 333n, accessHash: 1n, megagroup: true, left: true, date: 1 });
  const peerId = utils.getPeer(chat);
  const chatId = utils.getPeerId(chat);
  const visitor = { id: '8', chatId, kind: 'invite_hash', value: 'example', since: 10 };
  const entry = { name: 'preview', userId: '7', discussions: createDiscussionUpdates() };
  const state = { grants: 0, calls: [], saved: [], results: [], active: true,
    expires: Math.floor(Date.now()/1000)+60 };
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async msg => state.saved.push(msg.messageId) });
  const message = id => {
    const value = new Api.Message({ id, peerId, date: 42, message: 'test',
      ...(id >= 100 && { replyTo: new Api.MessageReplyHeader({ replyToMsgId: id-90 }) }) });
    Object.defineProperty(value, 'chat', { value: chat });
    return value;
  };
  const options = { userId: '7', account: 'preview', readable: new Map(), canRead: () => true,
    due: Array.from({ length: 12 }, (_,i) => ({ chatId, messageId: 100+i })),
    snapshot: { startedAt: 5, visitors: [visitor], cursors: new Map() },
    requestsFor: check => ({ invoke: async rpc => {
      assert.ok(rpc instanceof Api.messages.CheckChatInvite);
      state.grants++;
      return new Api.ChatInvitePeek({ chat, expires: state.expires });
    }, request: async task => { check(); const result = await task(); check(); return result; } }),
    store: { eligible: async () => state.active,
      deferred: { settle: async (_, item, outcome) => state.results.push(outcome) } },
    client: { getMessages: async (_, { ids }) => { state.calls.push(ids); return ids.map(message); } },
    processMessage: (...args) => handler.processMessage(entry, ...args) };
  return { options, state, entry, message, chatId, chat };
}

test('one preview grant and two batch reads verify twelve replies without seeding member caches', async () => {
  const { options, state, entry, message, chatId } = fixture();
  await retryReplies(options);
  assert.equal(state.grants, 1);
  assert.deepEqual(state.calls.map(ids => ids.length), [12,12]);
  assert.equal(state.saved.length, 12);
  assert.deepEqual(state.results, Array(12).fill(true));
  assert.equal(await entry.discussions.resolveOrigin(message(100), chatId, async () => message(10)), pendingDiscussionCheck);
  state.expires = 1;
  await retryReplies(options);
  assert.equal(state.grants, 2);
  assert.equal(state.calls.length, 2);
  assert.deepEqual(state.results.slice(12), Array(12).fill('access'));
});

test('preview revocation during the shared root lookup prevents every write', async () => {
  const { options, state } = fixture();
  const fetch = options.client.getMessages;
  options.client.getMessages = async (...args) => {
    const rows = await fetch(...args);
    if (state.calls.length === 2) state.active = false;
    return rows;
  };
  await retryReplies(options);
  assert.deepEqual(state.saved, []);
  assert.deepEqual(state.results, Array(12).fill(null));
});

test('a preview expiring while the batch is in flight pauses the whole page', async t => {
  const { options, state } = fixture();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const fetch = options.client.getMessages;
  options.client.getMessages = async (...args) => {
    const rows = await fetch(...args);
    Date.now.mock.mockImplementation(() => now + 120_000);
    return rows;
  };
  await retryReplies(options);
  assert.deepEqual(state.saved, []);
  assert.equal(state.calls.length, 1);
  assert.deepEqual(state.results, Array(12).fill(null));
});

test('protected previews and foreign roots cannot supply content', async () => {
  const { options, state, chat, message } = fixture();
  chat.noforwards = true;
  await retryReplies(options);
  assert.equal(state.calls.length, 0);
  chat.noforwards = false;
  options.client.getMessages = async (_, { ids }) => ids.map(id => id >= 100 ? message(id)
    : new Api.Message({ id, date: 42, peerId: new Api.PeerChannel({ channelId: 444n }) }));
  await retryReplies(options);
  assert.deepEqual(state.saved, []);
  assert.deepEqual(state.results.slice(12), Array(12).fill(false));
});
