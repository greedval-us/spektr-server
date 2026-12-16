import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { Api, TelegramClient, utils } from 'teleproto';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { dictionaries } from '../src/config/dictionary.ts';
import { DictionaryCatalog } from '../src/modules/dictionary/catalog.ts';
import { RuleTester } from '../src/modules/workspace/preview.ts';
import { listAccountNames } from '../src/config/index.js';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { createMatchFeed } from '../src/modules/matches/infrastructure/postgres/match-feed.js';
import { createMatchViews } from '../src/modules/matches/infrastructure/postgres/match-views.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { listSessionInfo } from '../src/modules/sessions/infrastructure/postgres/participation.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { loadStoredRules } from '../src/modules/rules/infrastructure/postgres/rules.js';
import { createTargetService } from '../src/db/targets.js';
import { createUnreadWaitStore } from '../src/modules/matches/infrastructure/postgres/unread-waits.js';
import { joinAttemptIntervalSeconds, unreadSchedule } from '../src/config/telegram.js';
import { startGrpcServer } from '../src/grpc/server.js';
import { createJoinWorker } from '../src/modules/targets/application/join-worker.js';
import { createMembershipService } from '../src/modules/sessions/memberships.js';
import { createSessionService } from '../src/modules/sessions/index.ts';
import { createTelegramMonitor } from '../src/telegram/client.js';

const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto)).spektr.v1;
const accountName = 'reader';
const sender = new Api.User({ id: 9007199254740993n, accessHash: 13n, firstName: 'Автор' });
const text = 'В группе говорили о Новых нейросетях и чатботах';
const matchedText = 'Новых нейросетях и чатботах';

async function snapshot(pool) {
  const result = await pool.query(`
    SELECT c.id, c.message_id, c.body, c.account, c.chat_id, c.message_details->>'sessionUserId' AS observer,
      m.kind, m.matched_text FROM captured_messages c LEFT JOIN message_matches m ON m.captured_message_id = c.id
    ORDER BY c.id, m.kind`);
  return result.rows;
}

function telegramTransport(t, pool) {
  const group = new Api.Channel({ id: 1987654321n, accessHash: 21n, title: 'Группа проверки',
    username: 'flow_group', megagroup: true, left: true, date: 100 });
  const self = new Api.User({ id: 77n, self: true, accessHash: 1n });
  const peer = utils.getPeer(group);
  const message = (id, date, user, body) => new Api.Message({ id, date, peerId: peer, fromId: utils.getPeer(user), message: body });
  const messages = [message(11, 99, sender, matchedText), message(12, 101, self, 'Новости группы'),
    message(13, 102, sender, text)];
  const state = { cursor: 10, joins: 0, dialogReads: 0, histories: [], receipts: [], retry: Promise.withResolvers(),
    chatId: utils.getPeerId(group), unexpected: [] };
  let client;
  state.changeMembership = joined => {
    group.left = !joined;
    return client.updates.dispatch(new Api.UpdateChannel({ channelId: group.id }), []);
  };
  state.push = () => client.updates.dispatch(new Api.UpdateNewChannelMessage({
    message: messages[2], pts: 17, ptsCount: 1,
  }), [group, sender].map(entity => [utils.getPeerId(entity), entity]));
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    client = this;
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    if (request instanceof Api.users.GetUsers) return [self];
    if (request instanceof Api.contacts.ResolveUsername && request.username === group.username) {
      return new Api.contacts.ResolvedPeer({ peer, chats: [group], users: [] });
    }
    if (request instanceof Api.channels.JoinChannel && utils.getPeerId(request.channel) === state.chatId) {
      group.left = false;
      state.joins++;
      return new Api.Updates({ chats: [group], users: [], updates: [], seq: 1, date: group.date });
    }
    if (request instanceof Api.messages.GetDialogs) {
      state.dialogReads++;
      const dialogs = group.left ? [] : [new Api.Dialog({ peer, topMessage: 13, readInboxMaxId: state.cursor,
        unreadCount: 13 - state.cursor })];
      return new Api.messages.Dialogs({ dialogs, chats: group.left ? [] : [group], users: [self, sender],
        messages: group.left ? [] : [messages[2]] });
    }
    if (!group.left && request instanceof Api.messages.GetHistory && utils.getPeerId(request.peer) === state.chatId) {
      state.histories.push(request.offsetId);
      if (state.histories.length === 2) await state.retry.promise;
      // The reader uses reverse pagination. Telegram returns the selected page newest first.
      const page = messages.filter(m => m.id >= request.offsetId).slice(0, request.limit).reverse();
      return new Api.messages.Messages({ messages: page, chats: [group], users: [self, sender] });
    }
    if (!group.left && request instanceof Api.channels.ReadHistory && utils.getPeerId(request.channel) === state.chatId) {
      const rows = await snapshot(pool);
      if (request.maxId === 13) await state.push(); // Redelivered while the read receipt is in flight.
      state.cursor = request.maxId;
      state.receipts.push({ maxId: request.maxId, rows });
      return true;
    }
    state.unexpected.push(request.className);
    throw new Error('Unexpected Telegram RPC ' + request.className);
  });
  return state;
}

test('joining outside Spektr updates the session, reads new matches and never submits a join', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL', timeout: 30_000,
}, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = 'manual_join_' + randomUUID().replaceAll('-', '');
  const admin = createPool(url.href);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  const telegram = telegramTransport(t, pool);
  telegram.retry.resolve();
  const collector = createMessageCollector({ loadRules: () => loadStoredRules(pool),
    saveMessage: (message, reasons) => saveMatches(pool, message, reasons) });
  const monitor = createTelegramMonitor({ apiId: 123, apiHash: 'a'.repeat(32), onMessage: collector.receive,
    shouldRead: collector.hasRules, unreadWaits: createUnreadWaitStore(pool),
    unreadTiming: { ...unreadSchedule, requestGapMs: 0, minimumSweepGapMs: 20 },
    onMembershipChange: identity => memberships.changed(identity) });
  const store = createMembershipStore(pool);
  const memberships = createMembershipService({ monitor, store });
  t.after(async () => {
    await memberships.stop();
    await monitor.stop();
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  await createRuleCatalog(pool).saveRule({ kind: 'sender', value: String(sender.id), priority: 5 });
  await collector.refreshRules();
  const data = Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 7)]);
  const session = await monitor.connect({ name: accountName, session: '1' + data.toString('base64') });
  memberships.connected(session);
  const count = async () => (await listSessionInfo(pool, [accountName], monitor.connectedSessions()))[0].joinedCount;
  await t.waitFor(async () => {
    assert.equal(await count(), 0);
    assert.ok(telegram.dialogReads >= 2); // Initial membership and unread sweeps both saw an empty account.
  });
  await telegram.changeMembership(true);
  await t.waitFor(async () => {
    assert.equal(await count(), 1);
    assert.equal(telegram.cursor, 13);
  }, { timeout: 10_000 });
  assert.deepEqual((await memberships.list({ accountName })).memberships.map(row => row.chatId), [telegram.chatId]);
  assert.deepEqual((await snapshot(pool)).map(row => [row.chat_id, row.message_id]), [[telegram.chatId, '13']]);
  assert.equal(telegram.joins, 0);
  assert.equal((await pool.query('SELECT 1 FROM telegram_join_targets')).rowCount, 0);
  assert.deepEqual(telegram.unexpected, []);
});

test('one assigned session joins a group, retries its unread suffix, and serves one committed capture', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL', timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-join-feed-'));
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = 'join_feed_' + randomUUID().replaceAll('-', '');
  const admin = createPool(url.toString());
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  const telegram = telegramTransport(t, pool);
  let monitor, memberships, worker, server, client, ui;
  const abortUi = new AbortController();
  t.after(async () => {
    telegram.retry.resolve();
    abortUi.abort();
    await ui?.catch(() => {});
    client?.close();
    await server?.stop();
    await worker?.stop();
    await memberships?.stop();
    await monitor?.stop();
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); await rm(directory, { recursive: true, force: true }); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  // A rejected reason insert must also roll back the preceding observation insert.
  await pool.query("ALTER TABLE message_matches ADD CONSTRAINT simulated_outage CHECK (kind <> 'sender')");
  const failures = [], committedDeliveries = [];
  const collector = createMessageCollector({ loadRules: () => loadStoredRules(pool),
    async saveMessage(message, reasons) {
      try { await saveMatches(pool, message, reasons); committedDeliveries.push(message.messageId); }
      catch (error) { failures.push([message.messageId, error.constraint]); throw error; }
    } });
  const api = { apiId: 123, apiHash: 'a'.repeat(32) };
  monitor = createTelegramMonitor({ ...api, onMessage: collector.receive, shouldRead: collector.hasRules,
    unreadWaits: createUnreadWaitStore(pool), requestSchedule: { globalGapMs: 5, accountGapMs: 10 },
    unreadTiming: { ...unreadSchedule, minimumSweepGapMs: 1000 } });
  memberships = createMembershipService({ monitor, store: createMembershipStore(pool), onSynchronized: () => worker.wake() });
  const saved = () => listAccountNames(directory);
  const targets = createTargetService({ pool, monitor, joinAttemptIntervalSeconds, isReadyForAssignment: memberships.isReadyForAssignment,
    refreshSessionMemberships: memberships.connected, listSavedSessions: saved });
  worker = createJoinWorker({ targets });
  const sessions = createSessionService({ ...api, directory, async connect(account) {
    const identity = await monitor.connect(account);
    memberships.connected(identity);
    worker.wake();
    return identity;
  } });
  const token = randomUUID();
  server = await startGrpcServer({ host: '127.0.0.1', port: 0, token, handlers: {
    ...sessions, ruleCatalog: createRuleCatalog(pool, collector.rulesChanged),
    dictionary: new DictionaryCatalog(pool, dictionaries),
    ruleTester: new RuleTester(pool, collector.preview),
    matchFeed: createMatchFeed(pool), matchViews: createMatchViews(pool),
    async listSessions() { return { sessions: await listSessionInfo(pool, await saved(), monitor.connectedSessions()) }; },
    targets: { ...targets, async add(request) { const added = await targets.add(request); worker.wake(); return added; } },
  } });
  client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  const headers = new grpc.Metadata();
  headers.set('authorization', 'Bearer ' + token);
  const rpc = (name, request = {}) => promisify(client[name].bind(client))(request, headers, { deadline: Date.now() + 5000 });
  await rpc('saveRule', { kind: 'phrase', value: 'новая нейросеть и чатбот', priority: 7 });
  const { revision, wikiHash } = await rpc('getDictionary');
  assert.equal((await rpc('readDictionaryPart', { hash: wikiHash, offset: 0 })).data.length, 1024 * 1024);
  assert.equal((await rpc('previewRules', { text })).total ?? 0, 0);
  const change = { revision, lemma: 'Чатбот', forms: ['чатботах', 'чатботами'] };
  const edited = await rpc('saveDictionaryEntry', change);
  assert.equal(edited.entries[0].lemma, 'чатбот');
  await assert.rejects(rpc('saveDictionaryEntry', change), { code: grpc.status.ABORTED });
  await assert.rejects(rpc('saveDictionaryEntry', { ...change, revision: edited.revision, lemma: 'дубль' }),
    { code: grpc.status.INVALID_ARGUMENT });
  assert.equal((await rpc('previewRules', { text })).reasons[0].matchedText, matchedText);
  const reloaded = await new DictionaryCatalog(pool, dictionaries).read();
  assert.deepEqual(reloaded.entries, edited.entries);
  const removed = await rpc('saveDictionaryEntry', { ...change, revision: edited.revision, remove: true });
  assert.equal((await rpc('previewRules', { text })).total ?? 0, 0);
  await rpc('saveDictionaryEntry', { ...change, revision: removed.revision });
  await rpc('saveRule', { kind: 'sender', value: String(sender.id), priority: 5 });
  assert.equal(collector.hasRules(), true, 'successful writes activate the matcher before the first poll');
  const data = Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 7)]);
  await writeFile(join(directory, accountName + '.session'), '1' + data.toString('base64'));
  assert.deepEqual(await rpc('connectSession', { accountName }), { accountName, userId: '77' });
  worker.start();
  const target = await rpc('addTarget', { reference: '@flow_group' });
  assert.equal(target.status, 'pending');
  await t.waitFor(() => assert.ok(telegram.receipts.length > 0, 'Waiting for the processed prefix'), { timeout: 35_000 });
  assert.deepEqual(failures, [['13', 'simulated_outage']]);
  assert.deepEqual(telegram.receipts, [{ maxId: 12, rows: [] }]);
  assert.equal(telegram.joins, 1);
  const { rows: [pacing] } = await pool.query(`SELECT next_attempt_at > now() + interval '74 minutes' AS waiting
    FROM telegram_join_pacing WHERE telegram_user_id = 77`);
  assert.equal(pacing.waiting, true);
  const [joined] = (await rpc('listTargets')).targets;
  assert.deepEqual([joined.id, joined.accountName, joined.chatId, joined.status], [target.id, accountName, telegram.chatId, 'joined']);
  assert.deepEqual((await rpc('listMatches')).items ?? [], []);
  await pool.query('ALTER TABLE message_matches DROP CONSTRAINT simulated_outage');
  await t.waitFor(() => assert.equal(telegram.histories.length, 2), { timeout: 45_000 });
  assert.deepEqual(telegram.histories, [11, 13]);
  // No writer can allocate an ID while the retry response is held in the Telegram transport.
  const { rows: [{ id }] } = await pool.query('SELECT (last_value + 1)::text AS id FROM captured_messages_id_seq');
  if (process.env.SPEKTR_FLOW_UI_SCRIPT) {
    const readyFile = join(directory, 'renderer-ready');
    ui = promisify(execFile)(process.execPath, [process.env.SPEKTR_FLOW_UI_SCRIPT], {
      timeout: 90_000, windowsHide: true, signal: abortUi.signal,
      env: { ...process.env, SPEKTR_FLOW_GRPC_PORT: String(server.port), SPEKTR_FLOW_TOKEN: token,
        SPEKTR_FLOW_READY_FILE: readyFile, SPEKTR_FLOW_EXPECTED: JSON.stringify({ id, text, matchedText }) },
    });
    ui.catch(() => {}); // A driver error can also occur between the readiness and final assertions.
    await Promise.race([t.waitFor(() => access(readyFile).then(() => true), { timeout: 60_000 }),
      ui.then(() => { throw new Error('The Electron driver exited before signaling readiness'); })]);
  }
  telegram.retry.resolve();
  await t.waitFor(() => assert.equal(telegram.cursor, 13), { timeout: 10_000 });
  await telegram.push(); // Redelivery after Telegram advanced its inbox.
  assert.deepEqual(committedDeliveries, ['13', '13', '13']);
  const observation = { id, message_id: '13', body: text, account: accountName, chat_id: telegram.chatId, observer: '77' };
  const rows = [{ ...observation, kind: 'phrase', matched_text: matchedText },
    { ...observation, kind: 'sender', matched_text: String(sender.id) }];
  assert.deepEqual(telegram.receipts, [{ maxId: 12, rows: [] }, { maxId: 13, rows }]);
  assert.deepEqual(await snapshot(pool), rows);
  const { items } = await rpc('listMatches');
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].id, items[0].text, items[0].account], [id, text, accountName]);
  assert.deepEqual(items[0].reasons.map(r => [r.kind, r.matchedText]), [['phrase', matchedText], ['sender', String(sender.id)]]);
  assert.deepEqual(telegram.unexpected, []);
  if (ui) {
    const { stdout } = await ui;
    t.diagnostic(stdout.trim());
  }
});
