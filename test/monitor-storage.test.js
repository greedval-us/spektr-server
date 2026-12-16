import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Api, TelegramClient, utils } from 'teleproto';
import { EditedMessageEvent } from 'teleproto/events';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { loadStoredRules } from '../src/modules/rules/infrastructure/postgres/rules.js';
import { createUnreadWaitStore } from '../src/modules/matches/infrastructure/postgres/unread-waits.js';
import { createDiscussionStore } from '../src/modules/matches/infrastructure/postgres/discussion-store.js';
import { createTelegramMonitor } from '../src/telegram/client.js';

test('live and unread delivery commit one observation with both reasons before Telegram read acknowledgement', {
  skip: !process.env.TEST_DATABASE_URL, timeout: 20000,
}, async t => {
  const schema = 'monitor_test_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  let monitor;
  t.after(async () => {
    await monitor?.stop();
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const catalog = createRuleCatalog(pool);
  await catalog.saveCollection({ name: 'Новости' });
  const [{ id: collectionId }] = (await catalog.listRules()).collections;
  const senderId = '9007199254740993';
  await catalog.saveRule({ kind: 'phrase', value: 'связь', priority: 7, comment: 'Тема', collectionId });
  await catalog.saveRule({ kind: 'sender', value: senderId, priority: 5, comment: 'Автор', collectionId });
  const collector = createMessageCollector({ loadRules: () => loadStoredRules(pool),
    saveMessage: (message, matches) => saveMatches(pool, message, matches) });
  await collector.refreshRules();

  const channel = new Api.Channel({ id: 111n, accessHash: 22n, title: 'News', date: 10 });
  const peer = new Api.PeerChannel({ channelId: channel.id });
  const raw = new Api.Message({ id: 7, peerId: peer, date: 12, message: 'Проблемы со Связью',
    fromId: new Api.PeerUser({ userId: BigInt(senderId) }) });
  const acknowledged = Promise.withResolvers();
  let client;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    client = this;
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n, self: true }));
  t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    if (request instanceof Api.messages.GetDialogs) return new Api.messages.Dialogs({
      dialogs: [new Api.Dialog({ peer, readInboxMaxId: 6, topMessage: 7, unreadCount: 1 })],
      chats: [channel], users: [], messages: [raw],
    });
    if (request instanceof Api.messages.GetHistory) return new Api.messages.Messages({ messages: [raw], chats: [channel], users: [] });
    if (request instanceof Api.channels.ReadHistory) {
      const snapshot = await pool.query(`SELECT c.body,c.priority,c.message_details->>'sessionUserId' AS observer,
        m.kind,m.matched_text,m.collection_name,m.comment FROM captured_messages c
        JOIN message_matches m ON m.captured_message_id=c.id ORDER BY m.kind`);
      acknowledged.resolve({ maxId: request.maxId, rows: snapshot.rows });
      return true;
    }
    throw new Error('Unexpected RPC ' + request.className);
  });
  monitor = createTelegramMonitor({ apiId: 123, apiHash: 'x'.repeat(32), onMessage: collector.receive,
    unreadWaits: createUnreadWaitStore(pool) });
  const data = Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 1)]);
  await monitor.connect({ name: 'reader', session: '1' + data.toString('base64') });
  for (const [, handler] of client.listEventHandlers()) await handler({ message: raw });
  const common = { body: 'Проблемы со Связью', priority: 7, observer: '77', collection_name: 'Новости' };
  assert.deepEqual(await acknowledged.promise, { maxId: 7, rows: [
    { ...common, kind: 'phrase', matched_text: 'Связью', comment: 'Тема' },
    { ...common, kind: 'sender', matched_text: senderId, comment: 'Автор' },
  ] });
  for (const pts of [11, 13, 12]) {
    const message = new Api.Message({ id: 7, peerId: peer, date: 12, editDate: 15, fromId: raw.fromId, message: 'edit ' + pts });
    const update = new Api.UpdateEditChannelMessage({ message, pts, ptsCount: 1 });
    for (const [, handler] of client.listEventHandlers()) await handler(new EditedMessageEvent(message, update));
  }
  const saved = await pool.query("SELECT body,message_details->>'editPts' AS pts FROM captured_messages");
  assert.deepEqual(saved.rows, [{ body: 'edit 13', pts: '13' }]);
});

test('an already read channel collects a new comment through its unjoined discussion and records links before acknowledgement', {
  skip: !process.env.TEST_DATABASE_URL, timeout: 25000,
}, async t => {
  const schema = 'discussion_monitor_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  let monitor;
  t.after(async () => {
    await monitor?.stop();
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const collector = createMessageCollector({
    loadRules: async () => [{ kind: 'phrase', value: 'связь', priority: 3 }],
    saveMessage: (message, matches) => saveMatches(pool, message, matches),
  });
  await collector.refreshRules();
  const now = Math.floor(Date.now() / 1000);
  const channel = new Api.Channel({ id: 1987654321n, accessHash: 21n, broadcast: true, hasLink: true, date: now - 400 });
  const group = new Api.Channel({ id: 1987654322n, accessHash: 22n, left: true, megagroup: true });
  const channelPeer = utils.getPeer(channel), groupPeer = utils.getPeer(group);
  const root = new Api.Message({ id: 17, date: now - 120, peerId: groupPeer, fromId: channelPeer,
    fwdFrom: new Api.MessageFwdHeader({ date: now - 120, savedFromPeer: channelPeer, savedFromMsgId: 9 }) });
  const comment = new Api.Message({ id: 25, date: now + 60, peerId: groupPeer, fromId: new Api.PeerUser({ userId: 101n }),
    message: 'Проблемы со связью', replyTo: new Api.MessageReplyHeader({ replyToMsgId: 20, replyToTopId: root.id }) });
  Object.defineProperty(comment, 'chat', { value: group });
  const done = Promise.withResolvers();
  t.mock.method(TelegramClient.prototype, 'connect', async function () { Object.defineProperty(this, 'connected', { value: true }); });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n, self: true }));
  t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  t.mock.method(TelegramClient.prototype, 'getMessages', async (_peer, options) =>
    options.ids || options.offsetDate ? [root] : [comment]);
  t.mock.method(TelegramClient.prototype, 'invoke', async rpc => {
    if (rpc instanceof Api.messages.GetDialogs) return new Api.messages.Dialogs({
      dialogs: [new Api.Dialog({ peer: channelPeer, topMessage: 9, readInboxMaxId: 9, unreadCount: 0 })],
      chats: [channel], users: [], messages: [],
    });
    if (rpc instanceof Api.channels.GetFullChannel) return { fullChat: { id: channel.id, linkedChatId: group.id }, chats: [group] };
    if (rpc instanceof Api.messages.ReadDiscussion) {
      const result = await pool.query('SELECT c.body, c.message_details, m.matched_text FROM captured_messages c JOIN message_matches m ON m.captured_message_id = c.id');
      done.resolve({ rows: result.rows, read: rpc.readMaxId });
      return true;
    }
    throw Error('Unexpected RPC ' + rpc.className);
  });
  monitor = createTelegramMonitor({ apiId: 123, apiHash: 'x'.repeat(32), onMessage: collector.receive,
    shouldRead: collector.hasRules, unreadWaits: createUnreadWaitStore(pool), discussionStore: createDiscussionStore(pool) });
  const data = Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 1)]);
  await monitor.connect({ name: 'reader', session: '1' + data.toString('base64') });
  const { rows, read } = await done.promise;
  assert.equal(read, 25);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].matched_text, 'связью');
  assert.equal(rows[0].message_details.sessionUserId, '77');
  assert.deepEqual(rows[0].message_details.discussion, { channelId: utils.getPeerId(channel), discussionChatId: utils.getPeerId(group),
    postId: '9', rootId: '17', postUrl: 'https://t.me/c/1987654321/9', commentUrl: 'https://t.me/c/1987654321/9?comment=25' });
});
