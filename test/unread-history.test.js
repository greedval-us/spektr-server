import { SweepTrace } from '../src/modules/matches/infrastructure/telegram/sweep-reads.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { createCapturePolicy } from '../src/modules/capture/domain/policy.ts';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { createUnreadHistory } from '../src/modules/matches/infrastructure/telegram/unread-history.js';
import { createRequestScheduler } from '../src/telegram/request-scheduler.js';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { DiscussionRotation } from '../src/modules/matches/domain/discussion-rotation.ts';
import { IdleChecks } from '../src/modules/matches/domain/idle-checks.ts';
import { unreadSchedule } from '../src/config/telegram.js';

const self = new Api.User({ id: 923n, self: true });
const group = new Api.Chat({ id: 12n, title: 'Group', date: 1 });
const channel = new Api.Channel({ id: 1987654321n, accessHash: 10n, title: 'Channel', broadcast: true, date: 500 });

function row(entity, first, last, extras = {}) {
  return new Api.Dialog({ peer: utils.getPeer(entity), readInboxMaxId: first, topMessage: last,
    unreadCount: last - first, ...extras });
}

function msg(entity, id, date, extras = {}) {
  return new Api.Message({ peerId: utils.getPeer(entity), id, date, message: String(id), ...extras });
}

// Exercise Teleproto's real history pagination, message initialization and TL request types.
// Stub only its external RPC transport.
function fixture({ rows, chats, messages = [], participant, intercept, scanOptions }) {
  const client = new TelegramClient(new StringSession(''), 123, 'x'.repeat(32),
    { floodSleepThreshold: 0, baseLogger: new Logger('none') });
  const calls = [];
  const saved = [];
  const reads = [];
  let paced = true;
  client.invoke = async request => {
    assert.ok(paced, 'every network request must be separated by a pause');
    paced = false;
    calls.push(request);
    const override = intercept?.(request);
    if (override !== undefined) return override;
    if (request instanceof Api.messages.GetDialogs) {
      return new Api.messages.Dialogs({ dialogs: rows.filter(r => request.folderId == null ||
        request.folderId === (r.folderId ?? 0)), chats, users: [self], messages });
    }
    if (request instanceof Api.messages.GetFullChat) {
      return new Api.messages.ChatFull({ users: [self], chats, fullChat: new Api.ChatFull({ id: group.id,
        participants: new Api.ChatParticipants({ chatId: group.id, participants: [new Api.ChatParticipant({
          userId: self.id, date: 20,
        })] }) }) });
    }
    if (request instanceof Api.channels.GetParticipant) {
      assert.ok(request.participant instanceof Api.InputPeerSelf);
      return new Api.channels.ChannelParticipant({ participant, chats, users: [self] });
    }
    if (request instanceof Api.messages.GetHistory || request instanceof Api.messages.GetReplies) {
      const items = messages.filter(m => utils.getPeerId(m.peerId) === utils.getPeerId(request.peer) &&
        (!(request instanceof Api.messages.GetReplies) || request.msgId ===
          (m.replyTo?.replyToTopId ?? (m.replyTo?.forumTopic ? m.replyTo.replyToMsgId : 1))) &&
        (!request.offsetDate || m.date < request.offsetDate))
        .sort((a, b) => b.id - a.id);
      const index = request.offsetId ? items.findIndex(m => m.id < request.offsetId) : 0;
      const start = Math.max(0, (index < 0 ? items.length : index) + request.addOffset);
      return new Api.messages.Messages({ messages: items.slice(start, start + request.limit), chats, users: [self] });
    }
    if (request instanceof Api.messages.ReadDiscussion) {
      reads.push([utils.getPeerId(request.peer), request.msgId, request.readMaxId]);
      return true;
    }
    if (request instanceof Api.channels.ReadHistory || request instanceof Api.messages.ReadHistory) {
      reads.push([utils.getPeerId(request.channel ?? request.peer), request.maxId]);
      return true;
    }
    throw new Error('Unexpected RPC ' + request.className);
  };
  const options = { isActive: () => true, pause: async () => { paced = true; },
    processMessage: async m => { saved.push([utils.getPeerId(m.peerId), m.id]); } };
  return { client, scan: createUnreadHistory(client, scanOptions), options, saved, reads, calls };
}

function durable(startedAt = 500, visitors = []) {
  let lastDiscussionId = null;
  const cursors = new Map();
  const historyStore = {
    async snapshot(account, userId) {
      assert.deepEqual([account, userId], ['work', '923']);
      return { startedAt, lastDiscussionId, visitors, cursors: new Map(cursors) };
    },
    async saveDiscussionPosition(userId, id) {
      assert.equal(userId, '923');
      lastDiscussionId = id;
    },
    async advance(userId, chatId, topic, cursor) {
      assert.equal(userId, '923');
      cursors.set(chatId + ':' + topic, cursor);
    },
    async eligible() { return true; },
  };
  return { cursors, scanOptions: { account: 'work', userId: '923', historyStore } };
}

test('a deferred edit and new history share a membership check only within one sweep', async () => {
  const { cursors, scanOptions } = durable(20);
  cursors.set('-12:0', 9);
  scanOptions.historyStore.deferred = {
    due: async () => [{ chatId: '-12', messageId: 8, edited: true }], settle: async () => {},
  };
  const f = fixture({ rows: [row(group, 9, 10)], chats: [group], scanOptions, messages: [msg(group, 10, 21)],
    intercept(request) {
      if (request instanceof Api.messages.GetMessages) {
        return new Api.messages.Messages({ messages: [msg(group, 8, 20)], users: [self], chats: [group] });
      }
    } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-12', 8], ['-12', 10]]);
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetFullChat).length, 1);
  await f.scan(f.options);
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetFullChat).length, 2);
});

test('an unread archive cannot expand the monitoring window, even with a stale saved cursor', async () => {
  const id = utils.getPeerId(channel);
  const old = Date.UTC(2024, 0, 1) / 1000;
  const start = Date.UTC(2026, 0, 1) / 1000;
  for (const cursor of [undefined, 1]) {
    const { cursors, scanOptions } = durable(start);
    if (cursor) cursors.set(id + ':0', cursor);
    const f = fixture({ chats: [channel], rows: [row(channel, 0, 4)], scanOptions,
      messages: [msg(channel, 1, old), msg(channel, 2, start - 1), msg(channel, 3, start), msg(channel, 4, start + 1)] });
    await f.scan(f.options);
    assert.deepEqual(f.saved, [[id, 3], [id, 4]]);
    assert.equal(cursors.get(id + ':0'), 4);
  }
});

test('an entirely old unread archive takes one seek and no page replay', async () => {
  const { cursors, scanOptions } = durable(5000);
  const messages = Array.from({ length: 2000 }, (_, i) => msg(channel, i + 1, 500 + i));
  const seeks = [];
  const f = fixture({ chats: [channel], rows: [row(channel, 0, messages.length)], scanOptions, messages,
    intercept(request) {
      // Teleproto mutates the offset after receiving a page.
      if (request instanceof Api.messages.GetHistory) seeks.push(request.offsetDate);
    } });
  await f.scan(f.options);
  await f.scan(f.options);
  assert.deepEqual(f.saved, []);
  assert.equal(cursors.get(utils.getPeerId(channel) + ':0'), messages.length);
  assert.deepEqual(seeks, [5000]);
  assert.deepEqual(f.reads, []);
});

test('group activation overrides the older session boundary and applies to deferred edits', async () => {
  const { scanOptions } = durable(20);
  const store = scanOptions.historyStore;
  const snapshot = store.snapshot;
  store.snapshot = async (...args) => ({ ...await snapshot(...args), starts: new Map([['-12', 30]]) });
  const outcomes = [];
  store.deferred = {
    due: async () => [{ chatId: '-12', messageId: 7, edited: true }],
    settle: async (_, item, result) => outcomes.push(result),
  };
  const f = fixture({ chats: [group], rows: [row(group, 0, 10)], scanOptions,
    messages: [msg(group, 9, 29), msg(group, 10, 30)],
    intercept(request) {
      if (request instanceof Api.messages.GetMessages) {
        return new Api.messages.Messages({ messages: [msg(group, 7, 22)], users: [self], chats: [group] });
      }
    } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-12', 10]]);
  assert.deepEqual(outcomes, ['before_join']);
});

test('local progress survives restart, a phone reading ahead, and a partial write failure', async () => {
  const { cursors, scanOptions } = durable(502);
  const id = utils.getPeerId(channel);
  const input = { chats: [channel], rows: [row(channel, 4, 4)], scanOptions,
    messages: [1, 2, 3, 4].map(n => msg(channel, n, 500 + n)) };
  const first = fixture(input);
  await assert.rejects(first.scan({ ...first.options, processMessage: async m => {
    if (m.id === 3) throw Error('write failed');
    await first.options.processMessage(m);
  } }));
  assert.deepEqual(first.saved, [[id, 2]]);
  assert.equal(cursors.get(id + ':0'), 2);
  const second = fixture(input);
  await second.scan(second.options);
  await second.scan(second.options);
  assert.deepEqual(second.saved, [[id, 3], [id, 4]]);
  assert.deepEqual([...first.reads, ...second.reads], []);
});

test('visitor replay requires a pinned peer and live permission, never joins or marks read', async () => {
  const chat = new Api.Channel({ id: 456n, accessHash: 9n, megagroup: true, left: true, date: 1 });
  const chatId = utils.getPeerId(chat);
  const visitor = { id: '8', chatId, kind: 'username', value: 'public_test', since: 501 };
  const { scanOptions } = durable(500, [visitor]);
  const f = fixture({ scanOptions, rows: [], chats: [chat], messages: [msg(chat, 1, 500), msg(chat, 2, 501)],
    intercept(r) {
      if (r instanceof Api.contacts.ResolveUsername) return { peer: utils.getPeer(chat), chats: [chat] };
    } });
  const handler = createMessageHandler({ shouldRead: () => true, isStopping: () => false,
    onMessage: async m => f.saved.push(m.messageId) });
  const options = { ...f.options, processMessage: (...args) => handler.processMessage({ name: 'work', userId: '923' }, ...args) };
  visitor.chatId = '-100999';
  await f.scan(options);
  visitor.chatId = chatId;
  chat.noforwards = true;
  await f.scan(options);
  chat.noforwards = false;
  scanOptions.historyStore.eligible = async () => false;
  await f.scan(options);
  assert.deepEqual(f.saved, []);
  scanOptions.historyStore.eligible = async () => true;
  await f.scan(options);
  assert.deepEqual(f.saved, ['2']);
  assert.deepEqual(f.reads, []);
});

test('visitor history has no artificial upper bound on message IDs', async () => {
  const chat = new Api.Channel({ id: 459n, accessHash: 9n, left: true, megagroup: true });
  const chatId = utils.getPeerId(chat);
  const { scanOptions, cursors } = durable(500, [{ id: '10', chatId, kind: 'username', value: 'open_chat', since: 500 }]);
  const lastId = 0x7fffffff;
  const f = fixture({ scanOptions, chats: [chat], rows: [], messages: [msg(chat, lastId, 501)],
    intercept(request) {
      if (request instanceof Api.contacts.ResolveUsername) return { peer: utils.getPeer(chat), chats: [chat] };
    } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [[chatId, lastId]]);
  assert.equal(cursors.get(chatId + ':0'), lastId);
});

test('invite previews require an unexpired Telegram grant and stop after the target is removed', async () => {
  const chat = new Api.Channel({ id: 457n, accessHash: 9n, megagroup: true, left: true, date: 1 });
  const chatId = utils.getPeerId(chat);
  const visitor = { id: '9', chatId, kind: 'invite_hash', value: 'preview', since: 500 };
  const { scanOptions, cursors } = durable(500, [visitor]);
  let expires = 1;
  const f = fixture({ scanOptions, rows: [], chats: [chat],
    messages: Array.from({ length: 103 }, (_, i) => msg(chat, i + 1, 501)),
    intercept(r) {
      if (r instanceof Api.messages.CheckChatInvite) return new Api.ChatInvitePeek({ chat, expires });
    } });
  await f.scan(f.options);
  assert.equal(f.saved.length, 0);
  expires = Math.floor(Date.now() / 1000) + 60;
  scanOptions.historyStore.eligible = async () => f.saved.length < 100;
  await f.scan(f.options);
  assert.equal(cursors.get(chatId + ':0'), 100);
  scanOptions.historyStore.eligible = async () => true;
  await f.scan(f.options);
  assert.equal(f.saved.length, 103);
  assert.equal(f.reads.length, 0);
});

test('linked quiet check deadlines cap at thirty minutes and never apply to an unseen linked group', () => {
  let now = 0;
  const checks = new IdleChecks(unreadSchedule.idleIntervalsMs, () => now);
  const sweep = (linked = true) => {
    const versions = new Map([['feed', 'a']]);
    if (linked) versions.set('group', 'b');
    checks.begin(versions, new Set());
    return checks.skip('feed');
  };
  assert.equal(sweep(), false);
  for (const minutes of [5, 10, 20, 30, 30]) {
    checks.empty('feed', 'group');
    now += minutes * 60000 - 1;
    assert.equal(sweep(), true);
    now++;
    assert.equal(sweep(), false);
  }
  checks.empty('feed', 'group');
  assert.equal(sweep(false), false);
  checks.empty('feed', 'group');
  assert.equal(sweep(), false);
  checks.empty('feed', 'group');
  checks.changed('group');
  assert.equal(sweep(), false);
});

test('quiet forums keep their real check time and react to manual refresh, changes and errors', async () => {
  let now = 1000, failed = false;
  const health = new SessionHealth(900000, () => now);
  const chat = new Api.Channel({ id: 458n, accessHash: 9n, megagroup: true, forum: true, date: 1 });
  const id = utils.getPeerId(chat);
  const dialog = row(chat, 30, 30);
  let checks = 0;
  const idleChecks = new IdleChecks(unreadSchedule.idleIntervalsMs, () => now);
  const f = fixture({ scanOptions: { health, idleChecks }, rows: [dialog], chats: [chat], messages: [],
    intercept(request) {
      if (request instanceof Api.messages.GetForumTopics) {
        checks++;
        if (failed) throw Error('topics unavailable');
        return { count: 0, topics: [] };
      }
    } });
  async function sweep() {
    health.begin();
    await f.scan(f.options);
    health.finish();
    return checks;
  }
  assert.equal(await sweep(), 1);
  const checked = health.checkedAt(id);
  now += 60000;
  assert.equal(await sweep(), 1);
  assert.equal(health.summary(true).idleForums, 1);
  assert.equal(health.checkedAt(id), checked);
  assert.equal(health.reading(id), 'current');
  assert.equal(health.hasBacklog, false);
  now += 60000;
  assert.equal(await sweep(), 2);
  now += 240000;
  assert.equal(await sweep(), 2);
  health.prioritize(id);
  assert.equal(await sweep(), 3);
  assert.equal(health.summary(true).idleForums, 0);
  dialog.pts = 42;
  assert.equal(await sweep(), 4);
  dialog.topMessage++;
  failed = true;
  await assert.rejects(sweep());
  failed = false;
  assert.equal(await sweep(), 6);
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetDialogs).length, 8);
});

test('a complete two-page forum walk can back off, but an incomplete first page or a new version prevents it', async () => {
  const chat = new Api.Channel({ id: 558n, accessHash: 9n, megagroup: true, forum: true, date: 1 });
  const dialog = row(chat, 30, 30);
  const idleChecks = new IdleChecks([60000]);
  let checks = 0, incomplete = true;
  const f = fixture({ scanOptions: { idleChecks }, rows: [dialog], chats: [chat], messages: [], intercept(request) {
    if (!(request instanceof Api.messages.GetForumTopics)) return;
    checks++;
    const first = !request.offsetTopic;
    const topic = new Api.ForumTopic({ id: first ? 3 : 4, date: 10, short: first && incomplete,
      topMessage: 30, readInboxMaxId: 30, unreadCount: 0 });
    return { count: 2, topics: [topic], orderByCreateDate: true };
  } });
  await f.scan(f.options);
  assert.equal(checks, 2);
  incomplete = false;
  await f.scan(f.options);
  assert.equal(checks, 4);
  await f.scan(f.options);
  assert.equal(checks, 4);
  dialog.pts = 2;
  await f.scan(f.options);
  assert.equal(checks, 6);
});

test('short topic lists, live updates and pauses invalidate quiet forum checks', async () => {
  const chat = new Api.Channel({ id: 508n, accessHash: 9n, megagroup: true, forum: true, date: 1 });
  const id = utils.getPeerId(chat);
  const idleChecks = new IdleChecks([60000]);
  let checks = 0, enabled = true;
  const f = fixture({ scanOptions: { idleChecks, canReadChat: () => enabled }, rows: [row(chat, 30, 30)],
    chats: [chat], messages: [], intercept(request) {
      if (!(request instanceof Api.messages.GetForumTopics)) return;
      checks++;
      if (checks === 1) return { count: 1, topics: [new Api.ForumTopic({ id: 3, short: true })] };
      if (checks === 2) return { count: 2, topics: [] };
      if (checks === 3) idleChecks.changed(id);
      return { count: 0, topics: [] };
    } });
  for (let i = 0; i < 5; i++) await f.scan(f.options);
  assert.equal(checks, 4);
  idleChecks.changed(id);
  await f.scan(f.options);
  assert.equal(checks, 5);
  enabled = false;
  await f.scan(f.options);
  enabled = true;
  await f.scan(f.options);
  assert.equal(checks, 6);
});

test('an empty linked timeline frees rotation space only while both dialogs stay unchanged', async () => {
  const health = new SessionHealth(900000);
  const feed = new Api.Channel({ id: 721n, accessHash: 9n, broadcast: true, hasLink: true, date: 1 });
  const linked = new Api.Channel({ id: 722n, accessHash: 10n, megagroup: true, date: 1 });
  const other = new Api.Channel({ id: 723n, accessHash: 11n, broadcast: true, hasLink: true, date: 1 });
  const rows = [row(feed, 30, 30), row(linked, 20, 20)];
  const calls = [];
  const f = fixture({ scanOptions: { health, discussionPagesPerSweep: 1, discussionStore: {
    open: async () => ({ startedAt: 10, cursor: 20 }),
  } }, rows, chats: [feed, linked, other], messages: [], intercept(request) {
    if (request instanceof Api.channels.GetFullChannel) {
      const id = request.channel.channelId;
      calls.push(String(id));
      return { fullChat: { id, linkedChatId: linked.id }, chats: [feed, linked, other] };
    }
  } });
  const sweep = async () => { health.begin(); await f.scan(f.options); health.finish(); };
  await sweep();
  rows.push(row(other, 10, 10));
  await sweep();
  await sweep();
  assert.deepEqual(calls, ['721', '723']);
  assert.equal(health.summary(true).idleDiscussions, 2);
  assert.equal(health.summary(true).discussionChannels, 2);
  assert.equal(health.summary(true).deferredDiscussions, 0);
  assert.equal(health.commentsState(utils.getPeerId(feed)), 'current');
  rows[1].pts = 23;
  await sweep();
  assert.deepEqual(calls, ['721', '723', '721']);
});

test('forum replay uses local topic progress even when Telegram has no unread messages', async () => {
  const chat = new Api.Channel({ id: 458n, accessHash: 9n, megagroup: true, forum: true, date: 1 });
  const id = utils.getPeerId(chat);
  const { scanOptions, cursors } = durable();
  cursors.set(id + ':23', 25);
  const replyTo = new Api.MessageReplyHeader({ forumTopic: true, replyToMsgId: 23 });
  const messages = [msg(chat, 25, 501, { replyTo }), msg(chat, 30, 502, { replyTo })];
  const f = fixture({ scanOptions, rows: [row(chat, 30, 30)], chats: [chat], messages,
    intercept(r) {
      if (r instanceof Api.messages.GetForumTopics) return { count: 1, messages,
        topics: [new Api.ForumTopic({ id: 23, topMessage: 30, readInboxMaxId: 30, unreadCount: 0 })] };
    } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [[id, 30]]);
  assert.equal(cursors.get(id + ':23'), 30);
  assert.deepEqual(f.reads, []);
});

test('a comment replayed through group history still obeys the linked channel pause and scenario', async t => {
  t.mock.method(Date, 'now', () => 600_000);
  const chat = new Api.Channel({ id: 777n, accessHash: 7n, date: 1, megagroup: true });
  const entry = { name: 'reader', userId: '923', discussions: createDiscussionUpdates() };
  const channelId = utils.getPeerId(channel);
  entry.discussions.rememberThread({ channelId, postId: '9', postDate: 500, discussionChatId: utils.getPeerId(chat), rootId: '40' });
  for (const paused of [true, false]) {
    const capture = createCapturePolicy([
      { account: entry.name, userId: entry.userId, chatId: channelId, paused, collectionId: '1', minPriority: 3 },
    ]);
    const saved = [];
    const collector = createMessageCollector({ capture, loadRules: async () => [
      { kind: 'phrase', value: 'comment', collectionId: '1', priority: 4 },
      { kind: 'phrase', value: 'comment', collectionId: '2', priority: 5 },
    ], saveMessage: (message, matches) => saved.push([message.details.discussion?.commentUrl, matches.map(m => m.priority)]) });
    await collector.refreshRules();
    const handler = createMessageHandler({ onMessage: collector.receive, shouldRead: collector.hasRules, isStopping: () => false });
    const comment = msg(chat, 61, 501, { message: 'comment',
      replyTo: new Api.MessageReplyHeader({ replyToMsgId: 52, replyToTopId: 40 }) });
    const f = fixture({ rows: [row(chat, 60, 61)], chats: [chat], messages: [comment] });
    await f.scan({ ...f.options, processMessage: message => handler.processMessage(entry, message) });
    assert.deepEqual(saved, paused ? [] : [['https://t.me/c/1987654321/9?comment=61', [4]]]);
  }
});

test('paused chats keep their unread cursor, including a pause during a page', async () => {
  let enabled = false;
  const { scan, options, saved, reads, calls } = fixture({
    rows: [row(channel, 1, 3)], chats: [channel], messages: [msg(channel, 2, 501), msg(channel, 3, 502)],
    scanOptions: { canReadChat: id => enabled && id === utils.getPeerId(channel) },
  });
  await scan(options);
  assert.deepEqual(calls.map(request => request.className), ['messages.GetDialogs']);
  enabled = true;
  await scan({ ...options, async processMessage(message) { await options.processMessage(message); enabled = false; } });
  assert.equal(saved.length, 1);
  assert.deepEqual(reads, []);
  enabled = true;
  await scan(options);
  assert.deepEqual(reads, [[utils.getPeerId(channel), 3]]);
});

test('a pause while waiting to send a read receipt cancels only that chat', async () => {
  let blocked;
  const channelId = utils.getPeerId(channel);
  const f = fixture({ rows: [row(channel, 1, 2), row(group, 1, 2)], chats: [channel, group],
    messages: [msg(channel, 2, 501), msg(group, 2, 30)],
    scanOptions: { canReadChat: id => id !== blocked },
  });
  await f.scan({ ...f.options, async pause() {
    await f.options.pause();
    if (f.saved.length) blocked = channelId;
  } });
  assert.deepEqual(f.saved, [[channelId, 2], [utils.getPeerId(group), 2]]);
  assert.deepEqual(f.reads, [[utils.getPeerId(group), 2]]);
});

test('channels on pause leave the discussion budget available to other channels', async () => {
  const chats = [1n, 2n].map(id => new Api.Channel({ id, accessHash: 1n, broadcast: true, hasLink: true }));
  const f = fixture({ chats, rows: chats.map(chat => row(chat, 1, 1)),
    scanOptions: { discussionStore: {}, discussionPagesPerSweep: 1, canReadChat: id => id !== utils.getPeerId(chats[0]) },
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) return { fullChat: { id: request.channel.channelId }, chats: [] };
    },
  });
  await f.scan(f.options);
  assert.deepEqual(f.calls.filter(r => r instanceof Api.channels.GetFullChannel).map(r => r.channel.channelId), [2n]);
});

test('ten simultaneous readers page through two thousand groups within the shared request budget', async () => {
  const schedule = createRequestScheduler({ remaining: async () => 0 }, { globalGapMs: 4, accountGapMs: 20 });
  const starts = [];
  const signal = new AbortController().signal;
  await Promise.all(Array.from({ length: 10 }, async (_, account) => {
    const chats = Array.from({ length: 200 }, (_, i) => new Api.Channel({ id: BigInt(1 + account * 200 + i),
      accessHash: 1n, megagroup: true, date: 1 }));
    const last = chats.at(-1);
    const messages = [msg(last, 11, 21)];
    const dialogs = chats.map(chat => row(chat, 10, chat === last ? 11 : 10));
    const f = fixture({ chats, rows: dialogs, messages, intercept(request) {
      if (!(request instanceof Api.messages.GetDialogs)) return;
      if (request.offsetPeer instanceof Api.InputPeerEmpty) {
        return new Api.messages.DialogsSlice({ count: 200, dialogs: dialogs.slice(0, 100), chats: chats.slice(0, 100),
          messages: [], users: [] });
      }
      assert.equal(String(request.offsetPeer.channelId), String(chats[99].id));
      return new Api.messages.Dialogs({ dialogs: dialogs.slice(100), chats: chats.slice(100), messages, users: [] });
    } });
    const run = schedule(String(account + 1), signal);
    const invoke = f.client.invoke;
    f.client.invoke = request => run(() => {
      starts.push({ account, at: performance.now() });
      return invoke(request);
    });
    await f.scan(f.options);
    assert.deepEqual(f.saved, [[utils.getPeerId(last), 11]]);
    assert.deepEqual(f.reads, f.saved);
  }));
  assert.equal(starts.length, 40);
  const lastByAccount = new Map();
  let lastStart = -Infinity;
  for (const { account, at } of starts) {
    assert.ok(at - lastStart >= 3, 'all sessions share the global request interval');
    assert.ok(at - (lastByAccount.get(account) ?? -Infinity) >= 19, 'each session has its own request interval');
    lastStart = at;
    lastByAccount.set(account, at);
  }
});

test('discussion rotation counts unfinished channels once and wraps past a removed cursor', () => {
  const rotation = new DiscussionRotation(['-4', '-1'], '-3', 3);
  assert.deepEqual(rotation.selected, ['-4', '-1']);
  assert.equal(rotation.deferred, 0);
  assert.deepEqual(Array.from({ length: 4 }, () => rotation.takePage()), [true, true, true, false]);
  assert.equal(rotation.deferred, 1);
  assert.deepEqual(new DiscussionRotation(['-4', '-1'], '-5', 1).selected, ['-1']);
});

test('a new reader resumes comment checks after dialog reordering and removal of the previous channel', async () => {
  const { scanOptions } = durable();
  const health = new SessionHealth(60_000);
  const checked = [];
  async function sweep(ids) {
    const chats = ids.map(id => new Api.Channel({ id, accessHash: 1n, broadcast: true, hasLink: true }));
    const f = fixture({ chats, rows: chats.map(chat => row(chat, 0, 0)),
      scanOptions: { ...scanOptions, health, discussionStore: {}, discussionPagesPerSweep: 2 },
      intercept(request) {
        if (request instanceof Api.channels.GetFullChannel) {
          checked.push(String(request.channel.channelId));
          return { fullChat: { id: request.channel.channelId }, chats: [] };
        }
      } });
    await f.scan(f.options);
  }
  await sweep([3n, 1n, 2n, 4n]);
  assert.equal(health.summary(true).discussionChannels, 4);
  assert.equal(health.summary(true).deferredDiscussions, 2);
  await sweep([4n, 1n, 3n]);
  assert.deepEqual(checked, ['1', '2', '3', '4']);
  await sweep([1n]);
  assert.equal(health.summary(true).deferredDiscussions, 0);
});

test('caps discussion checks per sweep and rotates across channels without delaying ordinary unread messages', async () => {
  const channels = [1n, 2n, 3n, 4n, 5n].map(id => new Api.Channel({ id, accessHash: 1n, broadcast: true, hasLink: true }));
  const checked = [];
  const f = fixture({ chats: [group, ...channels], rows: [row(group, 10, 11), ...channels.map(chat => row(chat, 1, 1))],
    messages: [msg(group, 11, 21)], scanOptions: { discussionStore: {}, discussionPagesPerSweep: 2 },
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        checked.push(String(request.channel.channelId));
        return { fullChat: { id: request.channel.channelId }, chats: [] };
      }
    } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-12', 11]]);
  assert.deepEqual(checked, ['1', '2']);
  await f.scan(f.options);
  assert.deepEqual(checked, ['1', '2', '3', '4']);
  await f.scan(f.options);
  assert.deepEqual(checked, ['1', '2', '3', '4', '5', '1']);
});

test('scans joined groups and archived channels between the read marker, join time and snapshot top', async () => {
  const left = new Api.Channel({ id: 100n, accessHash: 7n, left: true });
  const chats = [channel, group, left];
  const f = fixture({ chats, rows: [row(self, 1, 4), row(left, 1, 4), row(group, 8, 13),
    row(channel, 50, 52, { folderId: 1 })], messages: [
    msg(group, 8, 20), msg(group, 9, 19), msg(group, 10, 20), msg(group, 12, 23, { out: true }),
    new Api.MessageService({ peerId: utils.getPeer(group), id: 13, date: 24 }),
    msg(channel, 51, 499), msg(channel, 52, 500), msg(channel, 53, 501),
  ] });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-12', 10], ['-12', 12], ['-1001987654321', 52]]);
  assert.deepEqual(f.reads, [['-12', 13], ['-1001987654321', 52]]);
});

test('commits only the successful prefix and continues with other chats on a storage failure', async () => {
  const f = fixture({ chats: [group, channel], rows: [row(group, 8, 11), row(channel, 50, 51)],
    messages: [msg(group, 9, 20), msg(group, 10, 20), msg(group, 11, 20), msg(channel, 51, 501)] });
  await assert.rejects(f.scan({ ...f.options, processMessage: async m => {
    if (m.id === 10) throw new Error('storage unavailable');
    await f.options.processMessage(m);
  } }));
  assert.deepEqual(f.saved, [['-12', 9], ['-1001987654321', 51]]);
  assert.deepEqual(f.reads, [['-12', 9], ['-1001987654321', 51]]);
});

test('yields to another chat during a large backlog and resumes after acknowledged pages', async () => {
  const f = fixture({ chats: [group, channel], rows: [row(group, 0, 240), row(channel, 100, 101)],
    messages: [...Array.from({ length: 240 }, (_, i) => msg(group, i + 1, 100)), msg(channel, 101, 501)] });
  await f.scan(f.options);
  assert.deepEqual(f.saved.filter(([p]) => p === '-12').map(([, id]) => id),
    Array.from({ length: 240 }, (_, i) => i + 1));
  const other = f.saved.findIndex(([p]) => p !== '-12');
  assert.ok(other >= 0 && other < 240);
  assert.deepEqual(f.reads.at(-1), ['-12', 240]);
});

test('a flood wait during processing stops the sweep before acknowledging the successful prefix', async () => {
  const f = fixture({ chats: [channel, group], rows: [row(channel, 50, 52), row(group, 8, 9)],
    messages: [msg(channel, 51, 501), msg(channel, 52, 502), msg(group, 9, 20)] });
  await assert.rejects(f.scan({ ...f.options, processMessage: async message => {
    if (message.id === 52) throw Object.assign(new Error(), { errorMessage: 'FLOOD_WAIT_45' });
    await f.options.processMessage(message);
  } }), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 45 });
  assert.deepEqual(f.saved, [[utils.getPeerId(channel), 51]]);
  assert.deepEqual(f.reads, []);
  assert.ok(f.calls.at(-1) instanceof Api.messages.GetHistory);
});

test('skips a departed self participant and propagates flood waits without further requests', async () => {
  const undated = new Api.Channel({ id: 98n, accessHash: 10n });
  const f = fixture({ chats: [undated, group, channel], rows: [row(undated, 1, 2), row(group, 1, 2), row(channel, 1, 2)],
    participant: new Api.ChannelParticipantLeft({ peer: utils.getPeer(self) }),
    intercept(request) { if (request instanceof Api.messages.GetFullChat)
      throw Object.assign(new Error('sensitive'), { code: 420, errorMessage: 'FLOOD_WAIT_45' }); } });
  await assert.rejects(f.scan(f.options), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 45 });
  assert.ok(!f.calls.some(r => r instanceof Api.messages.GetHistory));
  assert.deepEqual(f.reads, []);
});

test('a stopped account issues no acknowledgements or additional RPCs after a pending write', async () => {
  const f = fixture({ chats: [channel], rows: [row(channel, 1, 3)],
    messages: [msg(channel, 2, 501), msg(channel, 3, 502)] });
  let active = true;
  await f.scan({ ...f.options, isActive: () => active, processMessage: async m => {
    await f.options.processMessage(m);
    active = false;
  } });
  assert.deepEqual(f.saved, [['-1001987654321', 2]]);
  assert.deepEqual(f.reads, []);
});

test('continues past a sliced dialog page ending in Saved Messages with the same top ID as the next peer', async () => {
  const empty = new Api.UserEmpty({ id: 130n });
  const messages = [msg(self, 3, 900), msg(channel, 3, 600)];
  let page = 0;
  const f = fixture({ chats: [channel], rows: [], messages, intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    page++;
    if (page === 1) return new Api.messages.DialogsSlice({ dialogs: [row(self, 3, 3)], messages, users: [self, empty], chats: [], count: 3 });
    if (page === 2) {
      assert.ok(request.offsetPeer instanceof Api.InputPeerSelf);
      assert.equal(request.offsetId, 3);
      return new Api.messages.DialogsSlice({ dialogs: [row(channel, 2, 3)], messages, users: [], chats: [channel], count: 3 });
    }
    return new Api.messages.Dialogs({ dialogs: [], messages: [], users: [], chats: [] });
  } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-1001987654321', 3]]);
  assert.equal(page, 3);
});

test('a deleted user at the end of a page does not block unread groups on this or the next page', async () => {
  const gone = new Api.UserEmpty({ id: 94n });
  const tail = new Api.Dialog({ peer: new Api.PeerUser({ userId: gone.id }), topMessage: 20 });
  const messages = [msg(channel, 21, 600), msg(group, 11, 250)];
  const f = fixture({ rows: [], chats: [channel, group], messages, intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    if (!request.excludePinned) return new Api.messages.DialogsSlice({
      dialogs: [row(channel, 20, 21), tail], messages, users: [gone], chats: [channel], count: 3,
    });
    assert.equal(utils.getPeerId(request.offsetPeer), utils.getPeerId(channel));
    assert.equal(request.offsetId, 21);
    return new Api.messages.Dialogs({ dialogs: [tail, row(group, 10, 11)], messages, users: [gone], chats: [group] });
  } });
  await f.scan(f.options);
  assert.deepEqual(f.reads, [[utils.getPeerId(channel), 21], [utils.getPeerId(group), 11]]);
});

test('a pinned-only page restarts without pins and repeated dialog offsets end the sweep', async () => {
  const messages = [msg(channel, 21, 600), msg(group, 11, 250)];
  const f = fixture({ rows: [], chats: [channel, group], messages, intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    const page = f.calls.length;
    assert.ok(page <= 4, 'repeated cursors must not cause another request');
    assert.equal(request.excludePinned, page !== 1);
    if (page === 2) assert.ok(request.offsetPeer instanceof Api.InputPeerEmpty);
    if (page === 3) assert.equal(request.offsetDate, 600);
    if (page === 4) assert.equal(request.offsetDate, 250);
    const dialog = page % 2 ? row(group, 10, 11, { pinned: page === 1 }) : row(channel, 20, 21);
    return new Api.messages.DialogsSlice({ dialogs: [dialog], messages, users: [], chats: [channel, group], count: 5 });
  } });
  await f.scan(f.options);
  assert.deepEqual(f.reads, [[utils.getPeerId(group), 11], [utils.getPeerId(channel), 21]]);
});

test('seeks over years of pre-join history while preserving messages in the second of joining', async () => {
  const f = fixture({ chats: [channel], rows: [row(channel, 0, 1000)],
    messages: Array.from({ length: 1000 }, (_, i) => msg(channel, i + 1, i < 998 ? 1 : 500)) });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-1001987654321', 999], ['-1001987654321', 1000]]);
  assert.ok(f.calls.filter(r => r instanceof Api.messages.GetHistory).length <= 4);
});

test('uses independent cursors for General and named topics across forum pages, even with a clear dialog', async () => {
  const forum = new Api.Channel({ id: 1100001234n, accessHash: 10n, megagroup: true, forum: true, date: 500 });
  const topic = (id, cursor, top) => new Api.ForumTopic({ id, peer: utils.getPeer(forum), date: 200,
    topMessage: top, readInboxMaxId: cursor, unreadCount: top > cursor ? 1 : 0 });
  const replyTo = new Api.MessageReplyHeader({ forumTopic: true, replyToMsgId: 30 });
  const messages = [msg(forum, 50, 510), msg(forum, 70, 520), msg(forum, 31, 501, { replyTo }),
    msg(forum, 91, 540, { replyTo }), msg(forum, 95, 541, { replyTo })];
  const f = fixture({ chats: [forum], rows: [row(forum, 95, 95)], messages, intercept(request) {
    if (!(request instanceof Api.messages.GetForumTopics)) return;
    if (request.offsetTopic === 0) return new Api.messages.ForumTopics({ count: 3,
      topics: [topic(30, 31, 91)], messages, chats: [forum], users: [] });
    assert.equal(request.offsetTopic, 30);
    assert.equal(request.offsetDate, 540);
    assert.equal(request.offsetId, 91);
    return new Api.messages.ForumTopics({ count: 3, topics: [topic(1, 50, 70), topic(40, 80, 80)],
      messages, chats: [forum], users: [] });
  } });
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-1001100001234', 91], ['-1001100001234', 70]]);
  assert.deepEqual(f.reads, [['-1001100001234', 30, 91], ['-1001100001234', 1, 70]]);
  assert.ok(!f.calls.some(r => r instanceof Api.messages.GetHistory || r instanceof Api.channels.ReadHistory));
});

test('retains the account FloodWait when shutdown overlaps an outstanding Telegram request', async () => {
  let active = true;
  const f = fixture({ chats: [group], rows: [row(group, 1, 5)], intercept(request) {
    if (request instanceof Api.messages.GetFullChat) {
      active = false;
      throw Object.assign(new Error('rate limit'), { code: 420, errorMessage: 'FLOOD_WAIT_180' });
    }
  } });
  await assert.rejects(f.scan({ ...f.options, isActive: () => active }),
    { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 180 });
  assert.deepEqual(f.reads, []);
});

test('uses the inbox cursor with hidden legacy members only while the fresh chat still confirms membership', async () => {
  for (const [members, fresh, expected] of [
    [new Api.ChatParticipantsForbidden({ chatId: group.id }), group, [100]],
    [new Api.ChatParticipantsForbidden({ chatId: group.id }), new Api.Chat({ id: group.id, left: true }), []],
    [new Api.ChatParticipants({ chatId: group.id, participants: [] }), group, []],
  ]) {
    const f = fixture({ chats: [group], rows: [row(group, 99, 100)], messages: [msg(group, 99, 5), msg(group, 100, 6)],
      intercept(request) {
        if (request instanceof Api.messages.GetFullChat) return new Api.messages.ChatFull({ users: [self],
          chats: [fresh], fullChat: new Api.ChatFull({ id: group.id, participants: members }) });
      } });
    await f.scan(f.options);
    assert.deepEqual(f.saved.map(([, id]) => id), expected);
    assert.deepEqual(f.reads.map(([, id]) => id), expected);
  }
});

test('a full deferred queue schedules catch-up even with quiet dialogs', async () => {
  const health = new SessionHealth(60_000);
  const due = Array.from({ length: 12 }, (_, i) => ({ chatId: '-10', messageId: i + 1 }));
  const historyStore = { snapshot: async () => ({ visitors: [], cursors: new Map() }),
    deferred: { due: async () => due, settle: async () => {} } };
  const scan = createUnreadHistory({ invoke: async () => new Api.messages.Dialogs({ dialogs: [] }) },
    { historyStore, health });
  for (const expected of [true, false]) {
    health.begin();
    await scan({ isActive: () => true, pause() {} });
    health.finish();
    assert.equal(health.hasBacklog, expected);
    due.pop();
  }
});

test('a transient deferred error schedules catch-up even for a short batch', async () => {
  const health = new SessionHealth(60_000);
  const { scanOptions, cursors } = durable();
  const chatId = utils.getPeerId(channel);
  cursors.set(chatId + ':0', 10);
  const results = [];
  scanOptions.historyStore.deferred = { due: async () => [{ chatId, messageId: 9 }],
    settle: async (_, item, result) => results.push(result) };
  const f = fixture({ rows: [row(channel, 10, 10)], chats: [channel], scanOptions: { ...scanOptions, health },
    intercept(request) { if (request instanceof Api.channels.GetMessages) throw Error('TIMEOUT'); } });
  health.begin();
  await f.scan(f.options);
  health.finish();
  assert.deepEqual(results, ['transient']);
  assert.equal(health.hasBacklog, true);
});

test('history resumes from the committed page after an offline interval and a phone read', async () => {
  const { scanOptions, cursors } = durable();
  const id = utils.getPeerId(channel);
  cursors.set(id + ':0', 1);
  const messages = Array.from({ length: 105 }, (_, i) => msg(channel, i + 2, 501 + i));
  let online = true;
  const f = fixture({ rows: [row(channel, 1, 106)], chats: [channel], messages, scanOptions,
    intercept(request) {
      if (request instanceof Api.messages.GetHistory && cursors.get(id + ':0') === 101) {
        online = false;
        throw Error('ECONNRESET');
      }
    } });
  await f.scan({ ...f.options, isActive: () => online });
  assert.equal(online, false);
  assert.equal(cursors.get(id + ':0'), 101);
  const restored = fixture({ rows: [row(channel, 106, 106)], chats: [channel], messages, scanOptions });
  await restored.scan(restored.options);
  assert.deepEqual([...f.saved, ...restored.saved].map(([, n]) => n), messages.map(m => m.id));
  assert.equal(cursors.get(id + ':0'), 106);
});

test('one paced dialog timeout retry per sweep, without replaying a flood wait', async () => {
  for (const mode of ['recover', 'timeout', 'rpc', 'socket', 'flood']) {
    let attempts = 0;
    const f = fixture({ rows: [], chats: [], intercept(request) {
      if (!(request instanceof Api.messages.GetDialogs)) return;
      attempts++;
      if (mode === 'flood') throw { errorMessage: 'FLOOD_WAIT_120' };
      if (attempts === 1 && mode === 'rpc') throw { errorMessage: 'TIMEOUT', code: 500 };
      if (attempts === 1 && mode === 'socket') throw Object.assign(Error(), { code: 'ETIMEDOUT' });
      if (mode === 'timeout' || attempts === 1) throw Object.assign(Error(), { name: 'TimeoutError' });
    } });
    if (['recover', 'rpc', 'socket'].includes(mode)) await f.scan(f.options);
    else await assert.rejects(f.scan(f.options));
    assert.equal(attempts, mode === 'flood' ? 1 : 2);
  }
});

test('dialog slices stop at the reported total of distinct peers, even across overlapping pages', async () => {
  const pages = [[group], [group, channel], [self]];
  const f = fixture({ rows: [], chats: [], intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    const peers = pages.shift();
    assert.ok(peers, 'no trailing probe after receiving all peers');
    return new Api.messages.DialogsSlice({ count: 3, dialogs: peers.map(peer => row(peer, 5, 5)),
      chats: [group, channel], users: [self], messages: [] });
  } });
  await f.scan(f.options);
  assert.equal(pages.length, 0);
});

test('a timeout restarts from the head with a smaller page and restores normal pagination', async () => {
  const calls = [];
  const f = fixture({ rows: [], chats: [], intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    calls.push([request.offsetId, request.limit]);
    if (calls.length === 2) throw Object.assign(Error(), { name: 'TimeoutError' });
    if (calls.length > 3) return;
    const peer = calls.length === 1 ? group : channel;
    return new Api.messages.DialogsSlice({ count: 3, dialogs: [row(peer, calls.length, calls.length)],
      chats: [peer], users: [], messages: [] });
  } });
  await f.scan(f.options);
  assert.deepEqual(calls, [[0, 100], [1, 100], [0, 50], [3, 100]]);
});

test('failed second dialog page leaves cursors untouched and the next scan also captures arrivals during backoff', async () => {
  const { cursors, scanOptions } = durable(20);
  const chats = [group, channel];
  for (const chat of chats) cursors.set(utils.getPeerId(chat) + ':0', 9);
  const messages = chats.map(chat => msg(chat, 10, 600));
  let recovering = false;
  const f = fixture({ rows: [], chats, messages, scanOptions, intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    if (!request.offsetId) return new Api.messages.DialogsSlice({ count: 2, dialogs: [row(group, 9, recovering ? 11 : 10)],
      chats: [group], messages, users: [] });
    if (!recovering) throw Object.assign(Error(), { name: 'TimeoutError' });
    return new Api.messages.Dialogs({ dialogs: [row(channel, 9, 10)], chats: [channel], messages, users: [] });
  } });
  await assert.rejects(f.scan(f.options));
  assert.deepEqual([...cursors.values()], [9, 9]);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.saved, []);
  recovering = true;
  messages.push(msg(group, 11, 601));
  await f.scan(f.options);
  assert.deepEqual(f.saved.sort(), [['-12', 10], ['-12', 11], ['-1001987654321', 10]].sort());
  assert.deepEqual([...cursors.values()], [11, 10]);
});

test('a dialog moving above the failed offset is captured in the same sweep after a timeout', async () => {
  const { cursors, scanOptions } = durable(20);
  const chats = [group, channel];
  for (const chat of chats) cursors.set(utils.getPeerId(chat) + ':0', 9);
  const messages = [msg(group, 10, 600), msg(channel, 10, 590)];
  let reordered = false;
  const f = fixture({ rows: [], chats, messages, scanOptions, intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    if (!reordered && !request.offsetId) return new Api.messages.DialogsSlice({
      count: 2, dialogs: [row(group, 9, 10)], chats, messages, users: [],
    });
    if (!reordered) {
      reordered = true;
      messages.push(msg(channel, 11, 601));
      throw Object.assign(Error(), { name: 'TimeoutError' });
    }
    const dialogs = request.offsetId ? [] : [row(channel, 9, 11), row(group, 9, 10)];
    return new Api.messages.Dialogs({ dialogs, chats, messages, users: [] });
  } });
  await f.scan(f.options);
  assert.deepEqual(f.saved.sort(), [['-12', 10], ['-1001987654321', 10], ['-1001987654321', 11]].sort());
  assert.deepEqual([...cursors.values()], [10, 11]);
});

test('transient dialog errors restart once, never process a partial index and preserve all arrivals', async () => {
  for (const error of [{ code: 500, errorMessage: 'RPC_CALL_FAIL' }, { code: 500, errorMessage: 'RPC_MCGET_FAIL' },
    { code: 500, errorMessage: 'INTERNAL' }, { cause: { code: 'ECONNRESET' } }, { code: 'EPIPE' }]) {
    let attempts = 0;
    const f = fixture({ rows: [row(group, 9, 10)], chats: [group], messages: [msg(group, 10, 600)],
      intercept(request) {
        if (request instanceof Api.messages.GetDialogs && ++attempts === 1) throw error;
      } });
    let pauses = 0;
    await f.scan({ ...f.options, retryPause: async () => { pauses++; } });
    assert.equal(attempts, 2);
    assert.equal(pauses, 1);
    assert.deepEqual(f.saved, [['-12', 10]]);
  }
});

test('only the failed history page is retried, even after a full page has been committed', async () => {
  const { cursors, scanOptions } = durable();
  const key = utils.getPeerId(channel) + ':0';
  cursors.set(key, 1);
  const messages = Array.from({ length: 105 }, (_, i) => msg(channel, i + 2, 501 + i));
  const offsets = [];
  const f = fixture({ rows: [row(channel, 1, 106)], chats: [channel], messages, scanOptions,
    intercept(request) {
      if (!(request instanceof Api.messages.GetHistory)) return;
      offsets.push(request.offsetId);
      if (offsets.length === 2) throw { code: 500, errorMessage: 'RPC_CALL_FAIL' };
    } });
  await f.scan({ ...f.options, retryPause: async () => assert.equal(cursors.get(key), 101) });
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetDialogs).length, 1);
  assert.equal(offsets.length, 3);
  assert.equal(offsets[1], offsets[2]);
  assert.equal(cursors.get(key), 106);
  assert.deepEqual(f.saved.map(([, id]) => id), messages.map(m => m.id));
});

test('exhausted retries preserve the failed cursor, finish the other chat and retain first error details', async () => {
  const { cursors, scanOptions } = durable(20);
  const trace = new SweepTrace();
  const chats = [group, channel];
  for (const chat of chats) cursors.set(utils.getPeerId(chat) + ':0', 9);
  let failing = true;
  let attempts = 0;
  const f = fixture({ scanOptions, chats, rows: chats.map(chat => row(chat, 9, 10)),
    messages: chats.map(chat => msg(chat, 10, 600)), intercept(request) {
      if (failing && request instanceof Api.messages.GetHistory && utils.getPeerId(request.peer) === '-12') {
        attempts++;
        throw { code: 500, errorMessage: 'RPC_CALL_FAIL', message: 'secret' };
      }
    } });
  await assert.rejects(f.scan({ ...f.options, trace }), { code: 'UNAVAILABLE' });
  assert.equal(attempts, 2);
  assert.deepEqual([...cursors.values()], [9, 10]);
  assert.deepEqual(trace.report('work', 1000), { scanId: trace.id, accountName: 'work', completedChats: 1,
    stage: 'history', method: 'messages.GetHistory', code: 'RPC_CALL_FAIL', attempt: 2, retryAt: 1000 });
  failing = false;
  await f.scan(f.options);
  assert.deepEqual([...cursors.values()], [10, 10]);
  assert.deepEqual(f.saved, [[utils.getPeerId(channel), 10], ['-12', 10]]);
});

test('permanent errors, cancellation and Telegram waits do not replay a history page', async () => {
  for (const error of [{ code: 400, errorMessage: 'CHANNEL_PRIVATE' }, { errorMessage: 'FLOOD_WAIT_120' },
    { name: 'AbortError', code: 'ECONNRESET' }, { code: 500, errorMessage: 'UNKNOWN' }]) {
    const f = fixture({ rows: [row(group, 9, 10)], chats: [group], intercept(request) {
      if (request instanceof Api.messages.GetHistory) throw error;
    } });
    await assert.rejects(f.scan({ ...f.options, retryPause: assert.fail }));
    assert.equal(f.calls.filter(r => r instanceof Api.messages.GetHistory).length, 1);
    assert.deepEqual(f.reads, []);
  }
});

test('losing eligibility during a retry prevents dispatch and cursor advancement', async () => {
  let active = true;
  const f = fixture({ rows: [row(group, 9, 10)], chats: [group], intercept(request) {
    if (request instanceof Api.messages.GetHistory) throw { code: 'ECONNRESET' };
  } });
  await f.scan({ ...f.options, isActive: () => active, retryPause: async () => { active = false; } });
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetHistory).length, 1);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.saved, []);
});

test('a network error during storage never replays processing or advances past the failed message', async () => {
  const { cursors, scanOptions } = durable(20);
  cursors.set('-12:0', 9);
  const f = fixture({ scanOptions, rows: [row(group, 9, 12)], chats: [group],
    messages: [10, 11, 12].map(id => msg(group, id, 600)) });
  let pauses = 0;
  await assert.rejects(f.scan({ ...f.options, retryPause: async () => { pauses++; },
    async processMessage(message) {
      if (message.id === 11) throw Object.assign(Error(), { code: 'ECONNRESET' });
      await f.options.processMessage(message);
    } }));
  assert.equal(pauses, 0);
  assert.equal(cursors.get('-12:0'), 10);
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetHistory).length, 1);
  await f.scan(f.options);
  assert.deepEqual(f.saved, [['-12', 10], ['-12', 11], ['-12', 12]]);
  assert.equal(cursors.get('-12:0'), 12);
});

test('a failed read receipt is not repeated as a transient Telegram read', async () => {
  const f = fixture({ rows: [row(group, 9, 10)], chats: [group], messages: [msg(group, 10, 600)],
    intercept(request) {
      if (request instanceof Api.messages.ReadHistory) throw { code: 500, errorMessage: 'RPC_CALL_FAIL' };
    } });
  await assert.rejects(f.scan(f.options));
  assert.equal(f.calls.filter(r => r instanceof Api.messages.ReadHistory).length, 1);
  assert.deepEqual(f.saved, [['-12', 10]]);
});

test('revoking a guest target during backoff prevents a second history RPC', async () => {
  const chat = new Api.Channel({ id: 456n, accessHash: 9n, left: true, megagroup: true });
  const chatId = utils.getPeerId(chat);
  const { scanOptions, cursors } = durable(500, [{ id: '8', chatId, kind: 'username', value: 'public_test', since: 500 }]);
  cursors.set(chatId + ':0', 10);
  let allowed = true;
  scanOptions.historyStore.eligible = async () => allowed;
  const f = fixture({ scanOptions, rows: [], chats: [chat], messages: [msg(chat, 11, 501)], intercept(request) {
    if (request instanceof Api.contacts.ResolveUsername) return { peer: utils.getPeer(chat), chats: [chat] };
    if (request instanceof Api.messages.GetHistory && allowed) throw { code: 'ECONNRESET' };
  } });
  await f.scan({ ...f.options, retryPause: async () => { allowed = false; } });
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetHistory).length, 1);
  assert.equal(cursors.get(chatId + ':0'), 10);
  assert.deepEqual(f.saved, []);
});

test('dialog retry cannot loop forever on an overlapping peer whose top keeps changing', async () => {
  let calls = 0;
  const f = fixture({ rows: [], chats: [group], intercept(request) {
    if (!(request instanceof Api.messages.GetDialogs)) return;
    if (++calls === 1) throw { errorMessage: 'RPC_CALL_FAIL', code: 500 };
    assert.ok(calls <= 6, 'stalled pagination must yield');
    return new Api.messages.DialogsSlice({ count: 4, dialogs: [row(group, calls, calls)],
      chats: [group], messages: [], users: [] });
  } });
  await f.scan(f.options);
  assert.ok(calls >= 3 && calls <= 6);
});

test('a complete forum topic after a short stub on a retried page is read once', async () => {
  const forum = new Api.Channel({ id: 1100001234n, accessHash: 10n, megagroup: true, forum: true, date: 500 });
  const topic = (id, short) => new Api.ForumTopic({ id, short, peer: utils.getPeer(forum), date: 500,
    topMessage: 50, readInboxMaxId: 49, unreadCount: 1 });
  let calls = 0;
  const f = fixture({ chats: [forum], rows: [row(forum, 50, 50)], messages: [msg(forum, 50, 510)],
    intercept(request) {
      if (!(request instanceof Api.messages.GetForumTopics)) return;
      if (++calls === 2) throw { code: 500, errorMessage: 'RPC_CALL_FAIL' };
      return { count: 2, topics: calls === 1 ? [topic(1, true)] : [topic(1, false), topic(30, true)], messages: [] };
    } });
  await f.scan(f.options);
  assert.equal(calls, 3);
  assert.deepEqual(f.saved, [[utils.getPeerId(forum), 50]]);
});

test('a failed dialog index preserves manual checks including requests arriving during the scan', async () => {
  const health = new SessionHealth(60000);
  health.prioritize('first');
  const f = fixture({ rows: [], chats: [], scanOptions: { health }, intercept() {
    health.prioritize('second');
    throw { errorMessage: 'TIMEOUT' };
  } });
  await assert.rejects(f.scan(f.options));
  assert.deepEqual(health.takeRequests(), new Set(['first', 'second']));
});

test('each successful GetDialogs page keeps the watchdog alive across a long sweep', async () => {
  let now = 0;
  const health = new SessionHealth(100, () => now);
  health.begin();
  const peers = [group, channel, self];
  const f = fixture({ rows: [], chats: [], scanOptions: { health }, intercept() {
    now += 60;
    const peer = peers.shift();
    return new Api.messages.DialogsSlice({ count: 3, dialogs: [row(peer, 7, 7)],
      chats: [group, channel], users: [self], messages: [] });
  } });
  await f.scan(f.options);
  assert.equal(f.calls.length, 3);
});

test('a forum pagination cycle yields after the first repeated offset', async () => {
  const forum = new Api.Channel({ id: 1100001234n, accessHash: 10n, megagroup: true, forum: true, date: 500 });
  let calls = 0;
  const f = fixture({ chats: [forum], rows: [row(forum, 50, 50)], intercept(request) {
    if (!(request instanceof Api.messages.GetForumTopics)) return;
    const id = ++calls % 2 + 1;
    assert.ok(calls <= 3);
    return { count: 4, topics: [new Api.ForumTopic({ id, date: 500, topMessage: 50,
      readInboxMaxId: 50, unreadCount: 0 })], messages: [] };
  } });
  await f.scan(f.options);
  assert.equal(calls, 3);
});

test('dialog slices lacking a usable offset keep a backlog after the unpinned attempt', async () => {
  const health = new SessionHealth(60000);
  const f = fixture({ rows: [], chats: [], scanOptions: { health }, intercept() {
    return new Api.messages.DialogsSlice({ count: 3, dialogs: [row(channel, 7, 7)],
      chats: [], users: [], messages: [] });
  } });
  await f.scan(f.options);
  assert.equal(f.calls.length, 2);
  assert.equal(health.hasBacklog, true);
});

test('history resumes past a removed chat despite Telegram reordering and honors manual priority', async () => {
  const { readInRounds } = await import('../src/modules/matches/infrastructure/telegram/history-rounds.ts');
  const ids = Array.from({ length: 1000 }, (_, i) => i + 1).filter(id => id !== 500);
  for (const order of [ids, ids.toReversed()]) {
    const pending = order.map(id => ({ entity: new Api.Chat({ id: BigInt(id) }) }));
    const seen = [];
    let saved;
    await readInRounds({ pending, discussions: new Map() }, {
      visitors: [], after: '-500', priority: new Set(['-10']), replay: async () => {},
      rotation: new DiscussionRotation([], null, 1), available: () => seen.length < 4,
      availableHistory: () => seen.length < 4, saveHistory: async id => { saved = id; },
      readPage: async task => { seen.push(utils.getPeerId(task.entity)); return []; },
    });
    assert.deepEqual(seen, ['-10', '-501', '-502', '-503']);
    assert.equal(saved, '-503');
  }
});

test('51 discussions: recover a busy linked group, sample the head and keep rotating after a sweep', async t => {
  t.mock.method(Date, 'now', () => 250_000_000);
  const health = new SessionHealth(900000);
  const feeds = Array.from({ length: 51 }, (_, i) => new Api.Channel({
    id: BigInt(i + 1), date: 1, accessHash: 2n, broadcast: true, hasLink: true,
  }));
  const hot = feeds[0];
  const linked = new Api.Channel({id: 600n, date: 1, accessHash: 3n, megagroup: true, left: true});
  const fromId = utils.getPeer(hot);
  const root = msg(linked, 5, 1, {fromId, fwdFrom: new Api.MessageFwdHeader({
    fromId, channelPost: 11, savedFromPeer: fromId, savedFromMsgId: 11, date: 1,
  })});
  const messages = Array.from({length: 2401}, (_, i) => msg(linked, 100 + i, 500 + i * 100, {
    replyTo: new Api.MessageReplyHeader({replyToMsgId: 5}),
  }));
  const { scanOptions } = durable();
  const checked = new Set();
  let cursor = 99;
  const f = fixture({ chats: feeds, rows: feeds.map(chat => row(chat, 0, 0)), messages,
    scanOptions: { ...scanOptions, health, discussionStore: {
      open: async () => ({ startedAt: 500, cursor }),
      advance: async update => { assert.ok(update.cursor > cursor); cursor = update.cursor; },
    }},
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        const id = request.channel.channelId;
        checked.add(id);
        return { fullChat: { id, linkedChatId: id === hot.id ? linked.id : undefined }, chats: [hot, linked] };
      }
      if (request instanceof Api.channels.GetMessages) {
        return new Api.messages.Messages({messages: [root], chats: [hot, linked], users: []});
      }
    } });
  const sweep = async () => { health.begin(); await f.scan(f.options); health.finish(); };
  await sweep();
  assert.equal(cursor, 1799);
  assert.equal(f.saved[199][1], 2500);
  assert.equal(checked.size, 16);
  assert.equal(health.discussions.report(utils.getPeerId(hot)).lagSeconds, 70100);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetMessages).length, 1);
  await sweep();
  assert.equal(cursor, 2500);
  assert.equal(checked.size, 47);
  assert.equal(health.discussions.report(utils.getPeerId(hot)).lagSeconds, 0);
  assert.equal(new Set(f.saved.map(([, id]) => id)).size, 2401);
  assert.equal(f.reads.length, 0);
});

test('a fresh discussion hint jumps the rotation once while quiet channels keep their turn', async () => {
  const channels = [1n,2n,3n,4n,5n].map(id => new Api.Channel({id,accessHash:1n,broadcast:true,hasLink:true}));
  const checked = [];
  const changes = new Set([utils.getPeerId(channels[4])]);
  const f = fixture({ chats:channels,rows:channels.map(chat=>row(chat,1,1)),
    scanOptions:{discussionStore:{},discussionPagesPerSweep:2, changedDiscussions:changes},
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        checked.push(String(request.channel.channelId));
        return {fullChat:{id:request.channel.channelId},chats:[]};
      }
    } });
  await f.scan(f.options);
  assert.deepEqual(checked,['5','1']);
  await f.scan(f.options);
  assert.deepEqual(checked,['5','1','2','3']);
  assert.equal(changes.size,0);
});

test('live hints cannot monopolize a busy discussion rotation or displace manual checks',()=>{
  const ids = Array.from({length:54},(_,i)=>String(-1-i));
  const rotation = new DiscussionRotation(ids,null,16,new Set(['-54']),new Set(ids.slice(20)));
  assert.equal(rotation.selected[0],'-54');
  assert.ok(rotation.selected.includes('-21'));
  assert.ok(rotation.selected.includes('-8'));
  assert.equal(rotation.deferred,38);
});

test('late hints outside the 16 regular turns sample heads without advancing their history', async t => {
  let now = 250_000_000;
  t.mock.method(Date, 'now', () => now);
  const channels = Array.from({ length: 59 }, (_, i) => new Api.Channel({
    id: BigInt(i + 1), accessHash: 1n, broadcast: true, hasLink: true, date: 1,
  }));
  const groups = channels.map(({ id }) => new Api.Channel({
    id: id + 100n, accessHash: 2n, megagroup: true, left: true, date: 1,
  }));
  const { scanOptions, cursors } = durable();
  const hints = new Set(), recent = [], history = [];
  const states = new Map(channels.map(chat => [utils.getPeerId(chat), { startedAt: 500, cursor: 10 }]));
  for (const chat of channels) cursors.set(utils.getPeerId(chat) + ':0', 1);
  const health = new SessionHealth(900000);
  const f = fixture({
    chats: channels, rows: channels.map(chat => row(chat, 1, 1)),
    messages: groups.map(chat => msg(chat, 11, 249999)),
    scanOptions: { ...scanOptions, health, changedDiscussions: hints, discussionStore: {
      open: async key => states.get(key.channelId),
      async advance({ channelId, cursor }) {
        states.get(channelId).cursor = cursor;
        history.push(channelId);
      },
      async saveRecent({ channelId }, range) {
        states.get(channelId).recent = range;
        recent.push([channelId, range.top]);
      },
    } },
    intercept(request) {
      now += 5000;
      if (!(request instanceof Api.channels.GetFullChannel)) return;
      const i = Number(request.channel.channelId) - 1;
      if (i < 8) hints.add(utils.getPeerId(channels[16 + i]));
      return { fullChat: { id: channels[i].id, linkedChatId: groups[i].id }, chats: [channels[i], groups[i]] };
    },
  });
  await f.scan(f.options);
  assert.deepEqual(recent, channels.slice(16, 24).map(chat => [utils.getPeerId(chat), 11]));
  assert.deepEqual(history, channels.slice(0, 16).map(chat => utils.getPeerId(chat)));
  assert.equal((await scanOptions.historyStore.snapshot('work', '923')).lastDiscussionId, utils.getPeerId(channels[15]));
  assert.equal(hints.size, 0);
  assert.ok(health.summary(true).sweepRequests <= 96);
});

test('a light sweep with a large backlog expands rotation and a Telegram wait resets it', async () => {
  const channels = Array.from({length:54},(_,i)=>new Api.Channel({
    id:BigInt(i+1),accessHash:1n,broadcast:true,hasLink:true,
  }));
  const checked = new Set();
  let blocked = false;
  const f = fixture({chats:channels,rows:channels.map(chat=>row(chat,1,1)),
    scanOptions:{discussionStore:{}},
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        if (blocked) throw { code:420, errorMessage:'FLOOD_WAIT_60', seconds:60 };
        checked.add(String(request.channel.channelId));
        return {fullChat:{id:request.channel.channelId},chats:[]};
      }
    }});
  await f.scan(f.options);
  assert.equal(checked.size,16);
  await f.scan(f.options);
  assert.equal(checked.size,48);
  blocked=true;
  await assert.rejects(f.scan(f.options),{code:'RESOURCE_EXHAUSTED'});
  blocked=false;
  checked.clear();
  await f.scan(f.options);
  assert.equal(checked.size,16);
});

test('a completed nonempty pair waits for its deadline unless a dialog changes or a hint arrives', async t => {
  let now = 800_000;
  t.mock.method(Date, 'now', () => now);
  const feed = new Api.Channel({ id: 761n, accessHash: 9n, broadcast: true, hasLink: true, date: 1 });
  const linked = new Api.Channel({ id: 762n, accessHash: 10n, megagroup: true, date: 1 });
  const rows = [row(feed,30,30), row(linked,20,20)];
  const changes = new Set();
  let cursor = 19;
  const health = new SessionHealth(900000);
  const f = fixture({ rows, chats: [feed,linked], messages: [msg(linked,20,700)],
    scanOptions: { health, changedDiscussions: changes, discussionStore: {
      open: async () => ({ startedAt: 10, cursor }), advance: async row => { cursor = row.cursor; },
    } },
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        return { fullChat: { id: feed.id, linkedChatId: linked.id }, chats: [feed,linked] };
      }
    },
  });
  const reads = async () => {
    await f.scan(f.options);
    return f.calls.filter(r => r instanceof Api.messages.GetHistory).length;
  };
  assert.equal(await reads(), 1);
  assert.equal(cursor, 20);
  now += 60_000;
  assert.equal(await reads(), 1);
  now += 60_000;
  assert.equal(await reads(), 2);
  rows[1].pts = 42;
  assert.equal(await reads(), 3);
  changes.add(utils.getPeerId(feed));
  assert.equal(await reads(), 4);
});

test('GetDialogs wakes an unchanged channel for its first unjoined comments without skipping intermediate IDs', async t => {
  t.mock.method(Date, 'now', () => 800_000);
  let observed = 800_000;
  const health = new SessionHealth(900_000, () => observed);
  const feed = new Api.Channel({ id: 781n, accessHash: 9n, broadcast: true, hasLink: true, date: 1 });
  const linked = new Api.Channel({ id: 782n, accessHash: 10n, megagroup: true, left: true, date: 1 });
  const fromId = utils.getPeer(feed);
  const root = msg(linked, 5, 550, { fromId, fwdFrom: new Api.MessageFwdHeader({
    fromId, channelPost: 11, savedFromPeer: fromId, savedFromMsgId: 11, date: 550,
  }) });
  const replies = new Api.MessageReplies({ comments: true, channelId: linked.id, replies: 0 });
  const messages = [msg(feed, 11, 550, { post: true, replies })];
  const updates = createDiscussionUpdates();
  const { cursors, scanOptions } = durable();
  cursors.set(utils.getPeerId(feed) + ':0', 11);
  let cursor = 5;
  const f = fixture({ rows: [row(feed, 11, 11)], chats: [feed], messages,
    scanOptions: { ...scanOptions, health, changedDiscussions: updates.changed, observeDialogs: updates.observeDialogs,
      discussionStore: {
        open: async () => ({ startedAt: 500, cursor }), advance: async row => { cursor = row.cursor; },
      } },
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        return { fullChat: { id: feed.id, linkedChatId: linked.id }, chats: [feed, linked] };
      }
      if (request instanceof Api.channels.GetMessages) {
        return new Api.messages.Messages({ messages: [root], chats: [feed, linked], users: [] });
      }
    },
  });
  await f.scan(f.options);
  assert.equal(health.discussionCoverage().total, 1);
  assert.equal(health.discussionCoverage().withoutCounters, 0);
  observed += 300_000;
  await f.scan(f.options);
  assert.equal(health.discussionCoverage().checks, 1);
  assert.equal(health.discussionCoverage().unchecked5m, 1);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetFullChannel).length, 1);
  replies.replies = 2;
  replies.maxId = 7;
  for (const id of [6, 7]) messages.push(msg(linked, id, 600, { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }) }));
  await f.scan(f.options);
  await f.scan(f.options);
  assert.equal(health.discussionCoverage().checks, 2);
  assert.equal(health.discussionCoverage().unchecked3m, 0);
  assert.equal(health.discussionCoverage().withoutNotifications, 1);
  assert.deepEqual(f.saved.map(([, id]) => id), [6, 7]);
  assert.equal(cursor, 7);
  assert.equal(f.calls.filter(r => r instanceof Api.channels.GetFullChannel).length, 2);
  assert.equal(f.calls.filter(r => r instanceof Api.messages.GetDialogs).length, 4);
  // With gaps between IDs the recent read cannot certify chronological
  // coverage. History must still run even though both replies were seen.
  replies.replies = 4;
  replies.maxId = 11;
  for (const id of [9, 11]) messages.push(msg(linked, id, 650, { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }) }));
  const prior = f.calls.length;
  await f.scan(f.options);
  assert.deepEqual([...new Set(f.saved.map(([, id]) => id))], [6, 7, 9, 11]);
  assert.equal(cursor, 11);
  assert.equal(f.calls.slice(prior).filter(r => r instanceof Api.messages.GetHistory).length, 2);
  assert.equal(health.discussionCoverage().discussionRequests, f.calls.filter(r => !(r instanceof Api.messages.GetDialogs)).length);
});

test('discussion monitoring excludes disabled, paused and inaccessible channels before looking for missing counters', async () => {
  const health = new SessionHealth(900_000);
  const feeds = [91n, 92n, 93n, 94n].map(id => new Api.Channel({ id, accessHash: 9n, broadcast: true, hasLink: true, date: 1 }));
  const linked = new Api.Channel({ id: 95n, accessHash: 4n, megagroup: true, date: 1 });
  const seen = [];
  const f = fixture({ chats: feeds, rows: feeds.map(feed => row(feed, 2, 2)),
    scanOptions: { health, discussionStore: { open: async () => ({ startedAt: 1, cursor: 1 }) },
      canReadChat: id => id !== utils.getPeerId(feeds[0]),
      commentsEnabled: id => id !== utils.getPeerId(feeds[1]) },
    intercept(request) {
      if (request instanceof Api.channels.GetFullChannel) {
        seen.push(String(request.channel.channelId));
        if (String(request.channel.channelId) === String(feeds[3].id)) {
          return { fullChat: { id: feeds[3].id, linkedChatId: linked.id }, chats: [feeds[3], linked] };
        }
        return { fullChat: { id: feeds[2].id }, chats: [feeds[2]] };
      }
    },
  });
  await f.scan(f.options);
  assert.deepEqual(seen.sort(), ['93', '94']);
  assert.equal(health.discussionCoverage().total, 1);
  assert.equal(health.discussionCoverage().withoutCounters, 1);
});

test('037 reuses a confirmed member timeline only for contiguous pages and commits discussion progress separately', async t => {
  t.mock.method(Date, 'now', () => 1000000);
  for (const gap of [false, true]) {
    const feed = new Api.Channel({ id: 811n, accessHash: 7n, broadcast: true, hasLink: true, date: 1 });
    const linked = new Api.Channel({ id: 812n, accessHash: 8n, megagroup: true, date: 1 });
    const fromId = utils.getPeer(feed);
    const root = msg(linked, 10, 600, { fromId, fwdFrom: new Api.MessageFwdHeader({
      fromId, date:600, channelPost:5, savedFromPeer:fromId, savedFromMsgId:5,
    }) });
    const reply = msg(linked, gap ? 12 : 11, 700, { replyTo: new Api.MessageReplyHeader({ replyToMsgId:10 }) });
    const { cursors, scanOptions } = durable(500);
    cursors.set(utils.getPeerId(linked) + ':0', 9);
    cursors.set(utils.getPeerId(feed) + ':0', 5);
    let cursor = 9;
    const f = fixture({ rows:[row(feed,5,5),row(linked,9,reply.id)], chats:[feed,linked], messages:[root,reply],
      scanOptions:{ ...scanOptions, discussionStore:{
        open:async()=>({ startedAt:500, cursor }), advance:async row=>{ cursor=row.cursor; },
      } }, intercept(r) {
        if (r instanceof Api.channels.GetFullChannel) return { fullChat:{ id:feed.id, linkedChatId:linked.id }, chats:[feed,linked] };
      },
    });
    const comments = [];
    await f.scan({ ...f.options, processMessage:async(m, origin)=>{ if (origin) comments.push(m.id); } });
    assert.deepEqual(comments, [reply.id]);
    assert.equal(cursor, reply.id);
    assert.equal(cursors.get(utils.getPeerId(linked) + ':0'), reply.id);
    assert.equal(f.calls.filter(r => r instanceof Api.messages.GetHistory).length, gap ? 2 : 1);
  }
});

test('only a verified unchanged member pair reuses the discussion link across passes',async()=>{
  const feed=new Api.Channel({id:751n,accessHash:9n,broadcast:true,hasLink:true,date:1});
  const linked=new Api.Channel({id:752n,accessHash:10n,megagroup:true,date:1});
  const rows=[row(feed,30,30),row(linked,20,20)];
  let calls=0;
  const f=fixture({rows,chats:[feed,linked],messages:[],scanOptions:{discussionStore:{
    open:async()=>({startedAt:10,cursor:20})},health:new SessionHealth(900000),
    idleChecks:{begin(){},skip(){return false},empty(){}}
  },intercept(request){
    if(request instanceof Api.channels.GetFullChannel){
      calls++;return {fullChat:{id:feed.id,linkedChatId:linked.id},chats:[feed,linked]};
    }
  }});
  await f.scan(f.options);
  await f.scan(f.options);
  assert.equal(calls,1);
  rows[1].pts=40;
  await f.scan(f.options);
  assert.equal(calls,2);
});

test('a foreign date anchor cannot skip the first monitored second, even across a write failure and restart', async () => {
  const { cursors, scanOptions } = durable(1000);
  const id = utils.getPeerId(channel);
  const messages = Array.from({length: 402}, (_, i) => msg(channel, 2*i+7, i < 20 ? 999 : 1000 + Math.floor((i-20)/90)));
  const seen = new Set();
  const run = async fail => {
    const f = fixture({ scanOptions, rows:[row(channel,0,809)], chats:[channel], messages,
      intercept(request) {
        if (request instanceof Api.messages.GetHistory && request.offsetDate)
          return new Api.messages.Messages({ messages:[msg(group,799,999)], chats:[group], users:[] });
      } });
    await f.scan({...f.options, processMessage:async m=>{
      if (fail && m.id===449) throw Error('write interrupted');
      seen.add(m.id);
    }});
  };
  await assert.rejects(run(true));
  assert.ok(cursors.get(id+':0') < 449);
  await run(false);
  assert.deepEqual([...seen],Array.from({length:382},(_,i)=>47+2*i));
  assert.equal(cursors.get(id+':0'),809);
});
