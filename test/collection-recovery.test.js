import test from 'node:test';
import assert from 'node:assert/strict';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { Api, utils } from 'teleproto';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { readUnreadPage } from '../src/modules/matches/infrastructure/telegram/unread-pages.js';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';
import { unreadDialogs } from '../src/modules/matches/infrastructure/telegram/unread-dialogs.js';
import { scanDiscussionPosts } from '../src/modules/matches/infrastructure/telegram/discussion-posts.js';
import { SweepBudget, ThreadCooldown } from '../src/modules/matches/domain/sweep-budget.ts';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';

const entity = new Api.Channel({ id: 333n, accessHash: 1n, megagroup: true, hasLink: true, date: 1 });
const peerId = utils.getPeer(entity);
const chatId = utils.getPeerId(entity);
const reply = new Api.Message({ id: 11, peerId, date: 40, message: 'match',
  replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }) });
const page = { entity, cursor: 10, top: 11, joinedAt: 1 };

test('a confirmed out-of-window reply completes only its own revision without backoff', async () => {
  const queries = [];
  const queue = new DeferredReplies({ query: async (sql, values) => queries.push({ sql, values }) });
  await queue.settle('3', { chatId, messageId: 8, revision: '14' }, 'before_join');
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /DELETE FROM telegram_deferred_replies .*revision=\$4/);
  assert.deepEqual(queries[0].values, ['3', chatId, 8, '14']);
});

test('an edit cannot bring a pre-monitoring message into the live feed', async () => {
  const saved = [];
  const markers = [];
  const handler = createMessageHandler({
    deferred: { beginEdit: async (_, item) => { markers.push(item.messageId); } },
    shouldRead: () => true, isStopping: () => false,
    onMessage: async message => saved.push(message.messageId) });
  const entry = { name: 'work', userId: '7', verified: { promise: Promise.resolve(true) },
    monitoring: { startedAt: 10, starts: new Map([[chatId, 30]]) } };
  for (const date of [9, 29, 30]) {
    const message = new Api.Message({ id: date, peerId, date, editDate: 80, message: 'match' });
    await handler.receive(entry, { message, edited: true });
  }
  assert.deepEqual(saved, ['30']);
  assert.deepEqual(markers, [30]);
});

test('unresolved reply is queued before cursor advancement and revalidated on replay', async () => {
  const events = [];
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async message => events.push(message.messageId) });
  const entry = { name: 'mock', userId: '7', discussions: createDiscussionUpdates() };
  const options = { client: { getMessages: async (_, args) => args.ids ? [] : [reply] },
    request: fn => fn(), check() {}, processMessage: (...args) => handler.processMessage(entry, ...args),
    advance: async (_, id) => events.push('cursor-' + id), defer: async id => events.push('enqueue-' + id) };
  await assert.rejects(readUnreadPage(page, { ...options, defer: async () => { throw Error('db'); } }));
  assert.deepEqual(events, []);
  await readUnreadPage(page, options);
  assert.deepEqual(events, ['enqueue-11', 'cursor-11']);
  const root = new Api.Message({ id: 5, peerId, date: 20, message: 'original' });
  const replay = { ...options, requestsFor: () => options, userId: '7', readable: new Map([[chatId, entity]]),
    client: { getMessages: async (_, { ids }) => [ids[0] === 5 ? root : reply] },
    store: { deferred: { due: async () => [{ chatId, messageId: 11 }], settle: async (_, item, done) => events.push(done) } } };
  await retryReplies({ ...replay, canRead: () => false });
  await retryReplies({ ...replay, canRead: () => true });
  assert.deepEqual(events.slice(2), [null, '11', true]);
});

test('an empty result below the high water mark reports lag without advancing', async () => {
  let lag = false;
  await readUnreadPage(page, { client: { getMessages: async () => [] }, request: fn => fn(),
    stalled: () => { lag = true; }, advance: assert.fail });
  assert.equal(lag, true);
});

test('256 unavailable thread roots consume eight attempts per channel and resume at the next post', async t => {
  t.mock.method(Date, 'now', () => 100_000);
  const channel = new Api.Channel({ id: 123n, accessHash: 7n, broadcast: true });
  const updates = createDiscussionUpdates();
  for (let id = 1; id <= 256; id++) updates.postUpdated(new Api.Message({ id, post: true, date: 90,
    peerId: utils.getPeer(channel), replies: new Api.MessageReplies({ comments: true, replies: 1, channelId: entity.id, maxId: id + 1 }) }));
  let last = 0;
  const checked = [];
  const store = { threadCursors: async () => new Map(), threadPosition: async () => last,
    saveThreadPosition: async request => { last = request.postId; } };
  const cooldown = new ThreadCooldown();
  for (let i = 0; i < 2; i++) {
    const budget = new SweepBudget(cooldown);
    await scanDiscussionPosts({ channel, userId: '1', groupId: chatId, budget,
      client: { getMessages: async () => [] }, request: fn => fn(), isActive: () => true,
      getHintedPosts: updates.hintedPosts, store, invoke: async request => {
        checked.push(request.msgId);
        return { messages: [] };
      } }, { offsetId: 0, cursor: 0, startedAt: 1 });
    assert.equal(budget.postponed(utils.getPeerId(channel)), true);
  }
  assert.deepEqual(checked, Array.from({ length: 16 }, (_, i) => i + 1));
});

test('watchdog distinguishes a stalled scan from a Telegram wait and retains last successful check', () => {
  let now = 100;
  const health = new SessionHealth(100, () => now);
  health.begin();
  health.chat(chatId, 'current');
  now += 101;
  assert.equal(health.stalled, true);
  health.wait(500);
  assert.equal(health.stalled, false);
  now += 510;
  health.chat(chatId, 'lagging');
  health.finish();
  assert.equal(health.checkedAt(chatId), new Date(100).toISOString());
  assert.equal(health.summary(true).collectionState, 'lagging');
});

test('basic groups replay edits only after checking current membership and join time', async () => {
  const group = new Api.Chat({ id: 55n, title: 'group', date: 1 });
  const peer = utils.getPeer(group);
  const id = utils.getPeerId(group);
  const { readable } = await unreadDialogs(async () => new Api.messages.Dialogs({
    dialogs: [new Api.Dialog({ peer, topMessage: 12 })], chats: [group], users: [], messages: [],
  }), false);
  const seen = [], settled = [];
  let checks = 0;
  await retryReplies({ userId: '7', readable, snapshot: { visitors: [] }, canRead: () => true,
    requestsFor: () => ({ request: fn => fn(), invoke: async rpc => {
      assert.ok(rpc instanceof Api.messages.GetFullChat);
      checks++;
      return { chats: [group], users: [{ self: true, id: 7n }],
        fullChat: { participants: { participants: [{ userId: 7n, date: 9 }] } } };
    } }),
    client: { getMessages: async (_, { ids }) =>
      ids.map(n => new Api.Message({ id: n, peerId: peer, date: n })) },
    processMessage: async message => seen.push(message.id),
    store: { deferred: { due: async () => [8, 10].map(messageId => ({ chatId: id, messageId, edited: true })),
      settle: async (_, item, result) => settled.push(result) } } });
  assert.equal(checks, 1);
  assert.deepEqual(seen, [10]);
  assert.deepEqual(settled, ['before_join', true]);
});

test('deferred replies reuse roots from the batch and fetch other roots together', async () => {
  const calls = [], roots = [];
  const messages = [5, 6, 7, 11, 12, 13].map(id => new Api.Message({ id, peerId, date: 42,
    ...(id > 10 && { replyTo: new Api.MessageReplyHeader({ replyToMsgId: id - 6 }) }) }));
  const due = [5, 11, 12, 13].map(messageId => ({ chatId, messageId }));
  await retryReplies({ userId: '7', readable: new Map([[chatId, entity]]), canRead: () => true,
    requestsFor: () => ({ request: fn => fn() }), client: { getMessages: async (_, { ids }) => {
      calls.push(ids);
      return messages.filter(message => ids.includes(message.id));
    } }, processMessage: async (message, _, load) => {
      if (message.replyTo) roots.push((await load(message.replyTo.replyToMsgId)).id);
    }, store: { deferred: { due: async () => due, settle: async () => {} } } });
  assert.deepEqual(roots, [5, 6, 7]);
  assert.deepEqual(calls, [[5, 11, 12, 13], [6, 7]]);
});

test('48 member replies and their 48 different thread roots share one guarded ID lookup', async () => {
  const calls = [], roots = [];
  const due = Array.from({ length: 48 }, (_, i) => ({ chatId, messageId: 100 + i, rootId: 1 + i }));
  await retryReplies({ userId: '7', readable: new Map([[chatId,entity]]), canRead: () => true, due,
    requestsFor: () => ({ request: fn => fn() }), client: { getMessages: async (_, { ids }) => {
      calls.push(ids);
      return ids.map(id => new Api.Message({ id, peerId, date: 42,
        ...(id >= 100 && { replyTo: new Api.MessageReplyHeader({ replyToTopId: id-99, replyToMsgId: id-1 }) }) })).reverse();
    } }, processMessage: async (message, _, load) => {
      roots.push((await load(message.replyTo.replyToTopId)).id);
    }, store: { deferred: { settle: async (_, item, result) => assert.equal(result, true) } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 96);
  assert.deepEqual(roots, due.map(row => row.rootId));
});

test('a stale saved root cannot override a new header and a forbidden lookup cannot commit', async () => {
  const calls = [], saved = [], settled = [];
  const options = { userId: '7', readable: new Map([[chatId,entity]]), canRead: () => true,
    due: [{ chatId, messageId: 11, rootId: 4, edited: true, revision: '2' }],
    requestsFor: () => ({ request: fn => fn() }), client: { getMessages: async (_, { ids }) => {
      calls.push(ids);
      return ids.map(id => id === 11 ? reply : new Api.Message({ id, peerId, date: 40 }));
    } }, processMessage: async (message, _, load) => saved.push((await load(message.replyTo.replyToMsgId)).id),
    store: { deferred: { settle: async (_, item, result) => settled.push(result) } } };
  await retryReplies(options);
  assert.deepEqual(calls, [[11,4],[5]]);
  assert.deepEqual(saved, [5]);
  options.client.getMessages = async () => { throw { code: 403, errorMessage: 'CHANNEL_PRIVATE' }; };
  await retryReplies(options);
  assert.deepEqual(saved, [5]);
  assert.deepEqual(settled, [true, 'access']);
});

test('a foreign prefetched thread is rejected and a valid retry still resolves the correct root', async () => {
  const calls = [], saved = [];
  const foreign = new Api.PeerChannel({ channelId: 999n });
  await retryReplies({ userId: '7', readable: new Map([[chatId,entity]]), canRead: () => true,
    due: [{ chatId, messageId: 11, rootId: 5 }], requestsFor: () => ({ request: fn => fn() }),
    client: { getMessages: async (_, { ids }) => {
      calls.push(ids);
      return ids.map(id => id === 11 ? reply : new Api.Message({ id, peerId: ids.length === 2 ? foreign : peerId, date: 40 }));
    } }, processMessage: async (message, _, load) => saved.push((await load(message.replyTo.replyToMsgId)).peerId),
    store: { deferred: { settle: async (_, item, result) => assert.equal(result, true) } } });
  assert.deepEqual(calls, [[11,5],[5]]);
  assert.deepEqual(saved, [peerId]);
});

test('visitor and archival verification never prefetch stored root IDs', async () => {
  const { ReplyBatches } = await import('../src/modules/matches/infrastructure/telegram/reply-batches.ts');
  const calls = [];
  const batches = new ReplyBatches({ getMessages: async (_, { ids }) => { calls.push(ids); return []; } }, [
    { chatId, messageId: 11, rootId: 5 }, { chatId, messageId: 12, diagnostic: true, rootId: 6 },
  ]);
  await batches.page(entity, fn => fn(), 1, true);
  await batches.page(entity, fn => fn(), 1, false);
  assert.deepEqual(calls, [[11],[11,12]]);
});

test('replay batches member messages by chat and resolves each id separately', async () => {
  const calls = [], settled = [], seen = [];
  const due = [11, 12, 13].map(messageId => ({ chatId, messageId }));
  await retryReplies({ userId: '7', readable: new Map([[chatId, entity]]), canRead: () => true,
    requestsFor: () => ({ request: fn => fn() }), client: { getMessages: async (_, { ids }) => {
      calls.push(ids);
      return [new Api.Message({ id: 13, peerId, date: 42 }), reply];
    } }, processMessage: async msg => seen.push(msg.id),
    store: { deferred: { due: async () => due, settle: async (_, item, done) => settled.push([item.messageId, done]) } } });
  assert.deepEqual(calls, [[11, 12, 13]]);
  assert.deepEqual(seen, [11, 13]);
  assert.deepEqual(settled, [[11, true], [12, 'missing'], [13, true]]);
});

test('a failed root lookup is shared by 48 replies and retried on the next sweep', async () => {
  const due = Array.from({ length: 48 }, (_, i) => ({ chatId, messageId: 100 + i }));
  const settled = [];
  let calls = 0;
  const options = { userId: '7', readable: new Map([[chatId, entity]]), canRead: () => true, due,
    requestsFor: () => ({ request: fn => fn() }),
    client: { async getMessages(_, { ids }) {
      calls++;
      if (calls === 2) throw new Error('TIMEOUT');
      return ids.map(id => new Api.Message({ id, peerId, date: 42,
        ...(id >= 100 && { replyTo: new Api.MessageReplyHeader({ replyToMsgId: id - 90 }) }) }));
    } },
    processMessage: async (msg, _, load) => { await load(msg.id - 90); },
    store: { deferred: { settle: async (_, item, result) => settled.push(result) } } };
  await retryReplies(options);
  assert.equal(calls, 2);
  assert.deepEqual(settled, Array(48).fill('transient'));
  await retryReplies(options);
  assert.equal(calls, 4);
  assert.deepEqual(settled.slice(48), Array(48).fill(true));
});

test('one transport timeout postpones a shared batch without spending any reply attempts', async () => {
  const settled = [];
  let calls = 0;
  const options = { userId: '7', readable: new Map([[chatId, entity]]), canRead: () => true,
    due: [11, 12].map(messageId => ({ chatId, messageId })),
    requestsFor: () => ({ request: fn => fn() }),
    client: { async getMessages() { calls++; throw new Error('TIMEOUT'); } },
    store: { deferred: { settle: async (_, item, result) => settled.push(result) } } };
  await retryReplies(options);
  assert.equal(calls, 1);
  assert.deepEqual(settled, ['transient', 'transient']);
  const limits = [];
  options.store.deferred.recordLimit = async (_, item, check) => limits.push([item.messageId,check.result,check.rpc]);
  options.client.getMessages = async () => { throw { errorMessage: 'FLOOD_WAIT_120' }; };
  await assert.rejects(retryReplies(options), { errorMessage: 'FLOOD_WAIT_120' });
  assert.deepEqual(limits,[[11,'limited','FLOOD_WAIT_120']]);
  assert.equal(settled.length, 2);
});

test('no readable chat means no deferred SQL work', async () => {
  const queue = new DeferredReplies({ query: assert.fail });
  assert.deepEqual(await queue.due('7', undefined, new Set(), new Set()), []);
});
