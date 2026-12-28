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

test('a guest retry crossing the deadline retires only proven expired comments in a mixed batch', async t => {
  const deadline = 40 + 604800;
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now * 1000);
  const { options, state, message } = fixture();
  options.due = options.due.slice(0, 4);
  const channel = new Api.PeerChannel({ channelId: 777n });
  options.client.getMessages = async (_, { ids }) => ids.map(id => {
    const row = message(id);
    if (id >= 100 || id === 11) return row;
    now = deadline;
    row.fromId = channel;
    row.fwdFrom = new Api.MessageFwdHeader({
      fromId: channel, channelPost: id, date: id === 13 ? 41 : 40,
      ...(id !== 12 && { savedFromPeer: channel, savedFromMsgId: id }),
    });
    return row;
  });
  await retryReplies(options);
  // The ordinary reply and the newer post remain eligible. A send-as forward
  // without a verified source cannot prove that the third reply expired.
  assert.deepEqual(state.saved, ['101', '103']);
  assert.deepEqual(state.results, [true, true, 'root_unverified', true]);
});

test('an exhausted guest retry never falls back to member history', async () => {
  const { options, state } = fixture();
  for (const item of options.due) item.attempts = 8;
  options.client.getMessages = async (_, query) => { state.calls.push(query); return []; };
  await retryReplies(options);
  assert.deepEqual(state.calls, [{ ids: options.due.map(item => item.messageId) }]);
  assert.deepEqual(state.results, Array(12).fill('missing'));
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
  assert.deepEqual(state.results.slice(12), Array(12).fill('root_unverified'));
});

test('direct replies recover missing parents in one guarded lookup and process the newest revision once', async () => {
  const { options, state, message, chatId } = fixture();
  options.due = [
    { chatId, messageId: 100, revision: '9007199254740993', edited: true, editPts: 20 },
    { chatId, messageId: 101, revision: '8' },
    { chatId, messageId: 100, revision: '9007199254740992' },
  ];
  const revisions = [];
  options.store.deferred.settle = async (_, item, result) => revisions.push([item.revision, result]);
  options.client.getMessages = async (_, { ids }) => {
    state.calls.push(ids);
    if (ids[0] instanceof Api.InputMessageReplyTo) return [message(11), message(10)];
    return ids.filter(id => id >= 100).map(message);
  };
  await retryReplies(options);
  assert.deepEqual(state.saved, ['100', '101']);
  assert.deepEqual(revisions, [['9007199254740993', true], ['8', true]]);
  assert.deepEqual(state.calls.slice(0, 2), [[100, 101], [10, 11]]);
  assert.deepEqual(state.calls[2].map(input => input.id), [100, 101]);
});

test('a missing parent stays unconfirmed, and a fallback cannot replace it with another ID', async () => {
  const { options, state, message } = fixture();
  options.due = options.due.slice(0, 1);
  options.client.getMessages = async (_, { ids }) => ids[0] === 100 ? [message(100)] : [message(9)];
  await retryReplies(options);
  assert.deepEqual(state.saved, []);
  assert.deepEqual(state.results, ['root_missing']);
});

test('preview access revoked during parent recovery prevents delivery', async () => {
  const { options, state, message } = fixture();
  options.due = options.due.slice(0, 1);
  options.client.getMessages = async (_, { ids }) => {
    if (ids[0] instanceof Api.InputMessageReplyTo) {
      state.active = false;
      return [message(10)];
    }
    return ids[0] === 100 ? [message(100)] : [];
  };
  await retryReplies(options);
  assert.deepEqual(state.saved, []);
  assert.deepEqual(state.results, [null]);
});

test('protected parents cannot authorize delivery even when returned by the fallback', async () => {
  const { options, state, message } = fixture();
  options.due = options.due.slice(0, 1);
  options.client.getMessages = async (_, { ids }) => {
    if (ids[0] instanceof Api.InputMessageReplyTo) return [Object.assign(message(10), { noforwards: true })];
    return ids[0] === 100 ? [message(100)] : [];
  };
  await retryReplies(options);
  assert.deepEqual(state.saved, []);
  assert.deepEqual(state.results, ['root_restricted']);
});

test('nested replies cannot use a direct parent in place of a missing thread root', async () => {
  const { options, state, message } = fixture();
  options.due = options.due.slice(0, 1);
  const reply = message(100);
  reply.replyTo.replyToTopId = 7;
  options.client.getMessages = async (_, { ids }) => {
    state.calls.push(ids);
    return ids[0] === 100 ? [reply] : [];
  };
  await retryReplies(options);
  assert.deepEqual(state.calls, [[100], [7]]);
  assert.deepEqual(state.saved, []);
  assert.deepEqual(state.results, ['root_missing']);
});

test('new preview restrictions preserve the retry even if the original grant is still valid', async () => {
  const { options, state, chat } = fixture();
  options.due = options.due.slice(0,1);
  const updated = new Api.Channel({ id:chat.id, left:true, megagroup:true,
    bannedRights:new Api.ChatBannedRights({viewMessages:true,untilDate:0}) });
  const row = new Api.Message({ id:100, peerId:utils.getPeer(chat), date:42 });
  Object.defineProperty(row,'chat',{value:updated});
  options.client.getMessages = async () => [row];
  await retryReplies(options);
  assert.deepEqual(state.results,['access']);
  assert.deepEqual(state.saved,[]);
});
