import test from 'node:test';
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { readUnreadPage } from '../src/modules/matches/infrastructure/telegram/unread-pages.js';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';
import { scanDiscussionPosts } from '../src/modules/matches/infrastructure/telegram/discussion-posts.js';
import { SweepBudget, ThreadCooldown } from '../src/modules/matches/domain/sweep-budget.ts';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';

const entity = new Api.Channel({ id: 333n, accessHash: 1n, megagroup: true, hasLink: true, date: 1 });
const peerId = utils.getPeer(entity);
const chatId = utils.getPeerId(entity);
const reply = new Api.Message({ id: 11, peerId, date: 40, message: 'match',
  replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }) });
const page = { entity, cursor: 10, top: 11, joinedAt: 1 };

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
  const replay = { ...options, userId: '7', readable: new Map([[chatId, entity]]),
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

test('256 unavailable thread roots consume eight attempts per channel and resume at the next post', async () => {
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
