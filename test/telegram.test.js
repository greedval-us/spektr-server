import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, TelegramClient } from 'teleproto';
import { NewMessage } from 'teleproto/events';
import { BinaryReader } from 'teleproto/extensions';
import { StringSession } from 'teleproto/sessions';
import { createTelegramMonitor, normalizeMessage, startTelegram } from '../src/telegram/client.js';

const group = new Api.PeerChat({ chatId: 7654321n });

test('a verified account signals its own membership changes without reacting to other participants or ordinary posts', async t => {
  const id = 9007199254740993n;
  let client;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    client = this;
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id, self: true }));
  const changes = [];
  const monitor = createTelegramMonitor({ apiId: 123, apiHash: 'a'.repeat(32), onMessage() {},
    shouldRead: () => false, onMembershipChange: identity => changes.push(identity) });
  t.after(() => monitor.stop());
  const session = await monitor.connect({ name: 'reader', session: fakeSession(1) });
  const dispatch = update => client.updates.dispatch(update, []);
  const service = action => new Api.UpdateNewMessage({
    message: new Api.MessageService({ id: 1, peerId: group, fromId: new Api.PeerUser({ userId: id }), action }),
  });
  await dispatch(new Api.UpdateChatParticipantAdd({ userId: id - 1n, chatId: 17n }));
  await dispatch(service(new Api.MessageActionChatAddUser({ users: [id - 1n] })));
  await dispatch(new Api.UpdateNewMessage({ message: new Api.Message({ id: 2, peerId: group, date: 1, message: 'test' }) }));
  assert.deepEqual(changes, []);
  await dispatch(new Api.UpdateChannel({ channelId: 23n }));
  await dispatch(new Api.UpdateChatParticipantDelete({ chatId: 17n, userId: id }));
  await dispatch(new Api.UpdateChannelParticipant({ channelId: 23n, userId: id }));
  await dispatch(service(new Api.MessageActionChatJoinedByLink({ inviterId: 19n })));
  await dispatch(service(new Api.MessageActionChatAddUser({ users: [id] })));
  assert.deepEqual(changes, Array(5).fill(session));
});
const channel = new Api.PeerChannel({ channelId: 1987654321n });
const user = new Api.PeerUser({ userId: 9007199254740993n });

function message(fields = {}) {
  return new Api.Message({
    id: 37,
    date: 1700000000,
    peerId: group,
    fromId: user,
    message: 'текст',
    ...fields,
  });
}

function fakeSession(keyByte) {
  const data = Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, keyByte)]);
  return '1' + data.toString('base64');
}

const monitorOptions = { apiId: 12345, apiHash: 'x'.repeat(32), onMessage() {} };

test('cancelling a target RPC reaches the SDK and keeps the next scheduled request usable', async t => {
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n }));
  const abort = new AbortController();
  const signals = [];
  t.mock.method(TelegramClient.prototype, 'invoke', async (request, dcId, options) => {
    signals.push(options.abortSignal);
    if (signals.length === 1) abort.abort();
    options.abortSignal.throwIfAborted();
    return new Api.ChatInvite({ title: 'Group' });
  });
  const recordError = t.mock.fn();
  const monitor = createTelegramMonitor({ ...monitorOptions, shouldRead: () => false, recordError,
    unreadWaits: { remaining: async () => 0 }, requestSchedule: { globalGapMs: 0, accountGapMs: 0 } });
  t.after(() => monitor.stop());
  await monitor.connect({ name: 'reader', session: fakeSession(1) });
  const inspect = signal => monitor.targetAccount('reader', signal).inspect({ kind: 'invite_hash', value: 'example' });
  await assert.rejects(inspect(abort.signal), { code: 'UNAVAILABLE' });
  assert.equal((await inspect()).status, 'not_joined');
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false]);
  assert.equal(recordError.mock.callCount(), 0);
});

test('session usage counts a promoted shared read once at dispatch and isolates the snapshot', async t => {
  let client;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    client = this;
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n }));
  const gate = Promise.withResolvers();
  t.mock.method(TelegramClient.prototype, 'invoke', async () => gate.promise);
  const monitor = createTelegramMonitor({ ...monitorOptions, shouldRead: () => false,
    unreadWaits: { remaining: async () => 0 }, requestSchedule: { globalGapMs: 0, accountGapMs: 0 } });
  t.after(() => monitor.stop());
  await monitor.connect({ name: 'reader', session: fakeSession(1) });
  const read = (id, priority) => client.withDispatchCheck(() => {},
    () => client.invoke(new Api.messages.GetFullChat({ chatId: id })), priority);
  const pending = [read(1n, 'live'), read(2n, 'background'), read(2n, 'interactive'), read(3n, 'retry')];
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve({});
  await Promise.all(pending);
  const activity = () => monitor.healthFor('reader').summary(true).rpcActivity;
  const { usage, day } = activity();
  assert.equal(day, 3);
  assert.deepEqual({ ...usage, averageQueueMs: 0 },
    { interactive: 1, background: 0, live: 1, recovery: 0, maintenance: 0, messages: 0, join: 0, fresh: 0, retry: 1, probes: 0, sharedReads: 1, averageQueueMs: 0 });
  usage.interactive = 100;
  assert.equal(activity().usage.interactive, 1);
});

test('036 counts physical history pages once, keeping edits, repeats and empty reads visible', async t => {
  let client;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    client = this;
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 77n }));
  let page = [{id:2}];
  t.mock.method(TelegramClient.prototype,'invoke',async () => ({messages:page}));
  const monitor = createTelegramMonitor({ ...monitorOptions, shouldRead: () => false,
    unreadWaits: { remaining: async () => 0 }, requestSchedule: { globalGapMs: 0, accountGapMs: 0 } });
  t.after(() => monitor.stop());
  await monitor.connect({ name:'reader', session:fakeSession(1) });
  const read = () => client.invoke(new Api.messages.GetHistory({peer:new Api.InputPeerSelf(),limit:50,hash:0n}));
  await Promise.all([read(), read()]);
  await read();
  page = [{id:2,editDate:42}];
  assert.equal((await read()).messages[0].editDate,42);
  page = [];
  await read();
  const {rpc} = monitor.healthFor('reader');
  rpc.cacheHit();
  const {pageReads,emptyPages,repeatedPages,cacheHits,usage} = rpc.summary();
  assert.deepEqual([pageReads,emptyPages,repeatedPages,cacheHits,usage.sharedReads],[4,1,1,1,1]);
});

test('a Telegram wait stops other requests for the same account and survives reconnect', async t => {
  const clients = new Map();
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { get: () => true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async function () {
    const id = this.session.authKey.getKey()[0];
    clients.set(id, this);
    return new Api.User({ id: BigInt(id) });
  });
  const sent = [];
  const historyStarted = Promise.withResolvers();
  const releaseHistory = Promise.withResolvers();
  t.mock.method(TelegramClient.prototype, 'invoke', async function (request) {
    sent.push([this.session.authKey.getKey()[0], request.className]);
    if (request instanceof Api.messages.GetHistory) {
      historyStarted.resolve();
      await releaseHistory.promise;
      throw Object.assign(new Error(), { errorMessage: 'FLOOD_WAIT_120' });
    }
    return new Api.ChatInvite({ title: 'Group' });
  });
  const waits = new Map();
  const unreadWaits = {
    remaining: async id => waits.get(id) ?? 0,
    async postpone(id, seconds) { waits.set(id, seconds * 1000); },
  };
  const makeMonitor = () => createTelegramMonitor({ ...monitorOptions, shouldRead: () => false,
    unreadWaits, requestSchedule: { globalGapMs: 0, accountGapMs: 0 } });
  let monitor = makeMonitor();
  const connect = (name, id) => monitor.connect({ name, session: fakeSession(id) });
  const inspect = name => monitor.targetAccount(name).inspect({ kind: 'invite_hash', value: 'example' });
  try {
    await Promise.all([connect('first', 1), connect('second', 2)]);
    const history = assert.rejects(clients.get(1).invoke(new Api.messages.GetHistory({ peer: new Api.InputPeerSelf() })),
      { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 120 });
    await historyStarted.promise;
    const queued = assert.rejects(inspect('first'), { code: 'RESOURCE_EXHAUSTED' });
    assert.equal((await inspect('second')).status, 'not_joined');
    releaseHistory.resolve();
    await Promise.all([history, queued]);
    await monitor.stop();
    monitor = makeMonitor();
    await connect('first', 1);
    await assert.rejects(inspect('first'), { code: 'RESOURCE_EXHAUSTED' });
    assert.deepEqual(sent, [[1, 'messages.GetHistory'], [2, 'messages.CheckChatInvite']]);
  } finally {
    releaseHistory.resolve();
    await monitor.stop();
  }
});

test('a quiet account probes Telegram, tolerates temporary errors, and replaces a stalled transport', async t => {
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  const destroy = t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  const calls = t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    assert.ok(request instanceof Api.updates.GetState);
    throw Error('network');
  });
  const monitor = createTelegramMonitor({ ...monitorOptions, supervision: { probeMs: 1, maxFailures: 2, staleMs: 100 } });
  t.after(() => monitor.stop());
  const saved = { name: 'work', session: fakeSession(1) };
  await monitor.connect(saved);
  monitor.healthFor('work').lastRequest = 0;
  assert.equal(await monitor.probe('work'), 'online');
  assert.equal(await monitor.probe('work'), 'offline');
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(destroy.mock.callCount(), 1);
  await monitor.connect(saved);
  assert.equal(monitor.healthFor('work').probeFailures, 0);
  monitor.healthFor('work').wait(60_000);
  assert.equal(await monitor.probe('work'), 'online');
  assert.equal(calls.mock.callCount(), 2);
});

test('deletion guards a connected client and releases an offline transport before it can reconnect', async t => {
  let online = true;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { get: () => online });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  const destroy = t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  t.mock.method(console, 'info', () => {});
  const monitor = createTelegramMonitor(monitorOptions);
  t.after(() => monitor.stop());
  await monitor.connect({ name: 'work', session: fakeSession(1) });
  await assert.rejects(monitor.releaseInactive('work'), { code: 'FAILED_PRECONDITION' });
  assert.equal(destroy.mock.callCount(), 0);
  online = false;
  await monitor.releaseInactive('work');
  online = true;
  assert.deepEqual(monitor.connectedSessions(), []);
  assert.throws(() => monitor.targetAccount('work'), { code: 'UNAVAILABLE' });
  assert.equal(destroy.mock.callCount(), 1);
});

test('runtime connects share a client per name and key, including concurrent requests', async (t) => {
  const connect = t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  const monitor = createTelegramMonitor(monitorOptions);
  const a = { name: 'reader', session: fakeSession(1) };
  try {
    const identity = { accountName: 'reader', userId: '62' };
    assert.deepEqual(await Promise.all([monitor.connect(a), monitor.connect(a)]), [identity, identity]);
    assert.deepEqual(await monitor.connect(a), identity);
    // GramJS and Telethon can encode the same MTProto key in different strings.
    const alternate = new StringSession(a.session);
    await alternate.load();
    const session = alternate.save();
    assert.notEqual(session, a.session);
    assert.deepEqual(await monitor.connect({ name: a.name, session }), identity);
    await assert.rejects(monitor.connect({ name: 'shadow', session }), { code: 'ALREADY_EXISTS' });
    await assert.rejects(monitor.connect({ ...a, session: fakeSession(2) }), { code: 'ALREADY_EXISTS' });
    assert.equal(connect.mock.callCount(), 1);
    await assert.rejects(monitor.connect({ name: 'another', session: fakeSession(2) }), { code: 'ALREADY_EXISTS' });
  } finally {
    await monitor.stop();
  }
});

test('permanent authorization and retryable connection failures are distinct and release the account', async (t) => {
  const a = { name: 'reader', session: fakeSession(1) };
  const monitor = createTelegramMonitor(monitorOptions);
  t.mock.method(TelegramClient.prototype, 'connect', async () => {});
  const getMe = t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  try {
    await assert.rejects(monitor.connect({ ...a, session: 'bad data' }), { code: 'FAILED_PRECONDITION' });
    getMe.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('secret'), { errorMessage: 'SESSION_REVOKED' }); });
    await assert.rejects(monitor.connect(a), { code: 'FAILED_PRECONDITION' });
    getMe.mock.mockImplementationOnce(async () => { throw new Error('sensitive network details'); });
    await assert.rejects(monitor.connect(a), error => error.code === 'UNAVAILABLE' && !error.message.includes('sensitive'));
    assert.deepEqual(await monitor.connect(a), { accountName: 'reader', userId: '62' });
  } finally {
    await monitor.stop();
  }
});

test('shutdown cancels an in-flight account and declines subsequent connects', async (t) => {
  const started = Promise.withResolvers();
  const network = Promise.withResolvers();
  t.mock.method(TelegramClient.prototype, 'connect', async () => { started.resolve(); await network.promise; });
  const getMe = t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  const monitor = createTelegramMonitor(monitorOptions);
  const a = { name: 'reader', session: fakeSession(1) };
  const connecting = assert.rejects(monitor.connect(a), { code: 'UNAVAILABLE' });
  await started.promise;
  try {
    await monitor.stop();
    await connecting;
    await assert.rejects(monitor.connect(a), { code: 'UNAVAILABLE' });
  } finally {
    network.resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getMe.mock.callCount(), 0);
});

test('a replacement session reconnects the same name after a running account loses authorization', async (t) => {
  let connected;
  t.mock.method(TelegramClient.prototype, 'connect', async function () { connected = this; });
  t.mock.method(TelegramClient.prototype, 'getMe', async function () {
    this._selfInputPeer = new Api.InputPeerUser({ userId: 62n, accessHash: 123n });
    return new Api.User({ id: 62n });
  });
  const monitor = createTelegramMonitor(monitorOptions);
  try {
    await monitor.connect({ name: 'reader', session: fakeSession(1) });
    const first = connected;
    first.updates._suspendAuthorization(Object.assign(new Error(), { errorMessage: 'SESSION_REVOKED' }));
    await monitor.connect({ name: 'reader', session: fakeSession(2) });
    assert.notEqual(connected, first);
    assert.equal(first.listEventHandlers().length, 0);
  } finally {
    await monitor.stop();
  }
});

test('normalizes group message identity, timestamp and unformatted text', () => {
  const { details, ...observation } = normalizeMessage('primary', message());
  assert.deepEqual(observation, {
    account: 'primary',
    chatId: '-7654321',
    messageId: '37',
    senderId: '9007199254740993',
    text: 'текст',
    sentAt: new Date('2023-11-14T22:13:20.000Z'),
  });
  assert.deepEqual(details.chat, { id: '-7654321', kind: 'group', title: null, username: null });
  assert.equal(details.sender.id, '9007199254740993');
});

test('captures chat and sender fields from the update without resolving entities', () => {
  const incoming = message({ peerId: channel });
  const update = new Api.UpdateNewChannelMessage({ message: incoming, pts: 1, ptsCount: 1 });
  update._entities = new Map([
    ['-1001987654321', new Api.Channel({
      id: 1987654321n, title: 'Группа', username: 'local_group', megagroup: true, accessHash: 6789n,
    })],
    ['9007199254740993', new Api.User({
      id: 9007199254740993n, firstName: 'Анна', lastName: 'Иванова', username: 'local_sender',
      phone: 'private-phone', accessHash: 987654321n,
    })],
  ]);
  const event = new NewMessage().build(update);
  event._setClient({ _entityCache: new Map() });
  incoming.getChat = incoming.getSender = () => assert.fail('Entity resolution would make a Telegram request');

  const { details } = normalizeMessage('primary', event.message);
  assert.equal(details.version, 1);
  assert.deepEqual(details.chat, {
    id: '-1001987654321', kind: 'supergroup', title: 'Группа', username: 'local_group',
  });
  assert.deepEqual(details.sender, {
    id: '9007199254740993', kind: 'user', firstName: 'Анна', lastName: 'Иванова',
    title: null, username: 'local_sender', isBot: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(details)), details);
});

test('omits protected chats, protected messages and disappearing text or media before normalization', () => {
  for (const fields of [
    { noforwards: true }, { ttlPeriod: 86400 },
    { media: new Api.MessageMediaPhoto({ ttlSeconds: 15 }) },
  ]) {
    assert.equal(normalizeMessage('reader', message(fields)), null);
  }
  const protectedChat = message({});
  Object.defineProperty(protectedChat, 'chat', { value: new Api.Chat({ noforwards: true }) });
  assert.equal(normalizeMessage('reader', protectedChat), null);
});

test('retains reply identifiers without copying text or entities quoted from another message', () => {
  const fullText = `😀 Ссылка ${'продолжение '.repeat(300)}`;
  const incoming = message({
    message: fullText,
    editDate: 1700000001,
    replyTo: new Api.MessageReplyHeader({
      replyToMsgId: 31, replyToTopId: 9, replyToPeerId: channel, forumTopic: true,
      quoteText: 'цитата', quoteOffset: 2,
      quoteEntities: [new Api.MessageEntityItalic({ offset: 0, length: 6 })],
    }),
    fwdFrom: new Api.MessageFwdHeader({
      fromId: channel, date: 1699999999, channelPost: 11, postAuthor: 'редактор',
    }),
    entities: [new Api.MessageEntityTextUrl({ offset: 3, length: 6, url: 'https://example.org/article' })],
    views: 105,
    forwards: 4,
    replies: new Api.MessageReplies({ replies: 2, repliesPts: 99 }),
    pinned: true,
  });

  const { details, text } = normalizeMessage('primary', incoming);
  assert.equal(text, fullText);
  assert.equal(details.editedAt, '2023-11-14T22:13:21.000Z');
  assert.equal(details.topicId, '9');
  assert.equal(details.reply.messageId, '31');
  assert.equal(details.reply.peerId, '-1001987654321');
  assert.equal(details.reply.quoteText, undefined);
  assert.equal(details.reply.quoteOffset, undefined);
  assert.equal(details.reply.quoteEntities, undefined);
  assert.equal(details.forward.fromId, '-1001987654321');
  assert.equal(details.forward.messageId, '11');
  assert.equal(details.forward.sentAt, '2023-11-14T22:13:19.000Z');
  assert.equal(details.forward.postAuthor, 'редактор');
  assert.deepEqual(details.entities, [{ type: 'textUrl', offset: 3, length: 6, url: 'https://example.org/article' }]);
  assert.equal(details.views, 105);
  assert.equal(details.forwards, 4);
  assert.equal(details.replyCount, 2);
  assert.equal(details.pinned, true);
});

test('converts wire media and album IDs to strings while omitting file credentials and bytes', () => {
  const incoming = message({
    groupedId: 9007199254740995n,
    media: new Api.MessageMediaDocument({
      document: new Api.Document({
        id: 9007199254740996n, accessHash: 987654321n, fileReference: Buffer.from([1, 2, 3]),
        date: 1700000000, mimeType: 'video/mp4', size: 9007199254740997n, dcId: 2,
        attributes: [
          new Api.DocumentAttributeFilename({ fileName: 'report.mp4' }),
          new Api.DocumentAttributeImageSize({ w: 64, h: 48 }),
          new Api.DocumentAttributeVideo({ w: 640, h: 480, duration: 2.5 }),
          new Api.DocumentAttributeFilename({ fileName: 'ignored.mp4' }),
        ],
      }),
      video: true,
      spoiler: true,
    }),
  });
  const decoded = new BinaryReader(incoming.getBytes()).tgReadObject();
  const { details } = normalizeMessage('primary', decoded);
  assert.equal(details.groupedId, '9007199254740995');
  assert.deepEqual(details.media, {
    type: 'document', id: '9007199254740996', mimeType: 'video/mp4', size: '9007199254740997',
    fileName: 'report.mp4', width: 640, height: 480, duration: 2.5, spoiler: true, ttlSeconds: null,
    video: true, voice: false, round: false, sticker: false, animated: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(details)), details);
});

test('web previews, polls and reactions retain public metadata and exact IDs', () => {
  const webpage = new Api.WebPage({
    url: 'https://example.org', title: 'Title', siteName: 'Site', embedHtml: '<iframe></iframe>',
  });
  const preview = message({ media: new Api.MessageMediaWebPage({ webpage }) });
  assert.deepEqual(normalizeMessage('primary', preview).details.media, {
    type: 'webPage', url: 'https://example.org', title: 'Title', siteName: 'Site', description: null,
  });
  const poll = new Api.Poll({
    id: 9007199254740993n, closed: true, question: new Api.TextWithEntities({ text: 'Vote?' }),
    answers: ['Yes', 'No'].map(text => new Api.PollAnswer({ text: new Api.TextWithEntities({ text }) })),
  });
  const results = new Api.PollResults({ totalVoters: 3, solution: 'private' });
  const reactions = new Api.MessageReactions({ results: [
    new Api.ReactionCount({ reaction: new Api.ReactionEmoji({ emoticon: '👍' }), count: 2 }),
    new Api.ReactionCount({ reaction: new Api.ReactionCustomEmoji({ documentId: 9007199254740995n }), count: 1 }),
  ] });
  const vote = message({ media: new Api.MessageMediaPoll({ poll, results }), reactions });
  const { details } = normalizeMessage('primary', vote);
  assert.deepEqual(details.media, {
    type: 'poll', id: '9007199254740993', question: 'Vote?', answers: ['Yes', 'No'], totalVoters: 3, closed: true,
  });
  assert.deepEqual(details.reactions, [
    { type: 'emoji', emoji: '👍', documentId: null, count: 2 },
    { type: 'customEmoji', emoji: null, documentId: '9007199254740995', count: 1 },
  ]);
});

test('retains contact attachment type without serializing its phone or vCard', () => {
  const media = new Api.MessageMediaContact({
    phoneNumber: 'private-phone', firstName: 'Example', lastName: 'Contact', vcard: 'private-vcard', userId: 3n,
  });
  assert.deepEqual(normalizeMessage('primary', message({ media })).details.media, { type: 'contact' });
});

test('keeps channel posts when Telegram supplies only a display signature', () => {
  const post = message({ peerId: channel, post: true, fromId: undefined, postAuthor: 'editor' });
  const normalized = normalizeMessage('channel-reader', post);
  assert.equal(normalized.chatId, '-1001987654321');
  assert.equal(normalized.senderId, null);
  assert.equal(normalized.text, 'текст');
  assert.deepEqual(normalized.details.chat, {
    id: '-1001987654321', kind: 'channel_or_supergroup', title: null, username: null,
  });
  assert.equal(normalized.details.sender.id, '-1001987654321');
  assert.equal(normalized.details.postAuthor, 'editor');
});

test('messages sent on behalf of a channel have no user ID', () => {
  assert.equal(normalizeMessage('primary', message({ fromId: channel })).senderId, null);
});

test('a zero sender ID cannot match a user rule', () => {
  const sender = new Api.PeerUser({ userId: 0n });
  assert.equal(normalizeMessage('primary', message({ fromId: sender })).senderId, null);
});

test('media without a caption keeps its user ID for matching', () => {
  const photo = message({ peerId: channel, message: '', media: new Api.MessageMediaPhoto({
    photo: new Api.Photo({
      id: 9007199254740996n, accessHash: 987654321n, fileReference: Buffer.from([1, 2, 3]),
      sizes: [new Api.PhotoSize({ type: 'm', w: 200, h: 300, size: 123 })],
    }),
  }) });
  const normalized = normalizeMessage('primary', photo);
  assert.equal(normalized.senderId, '9007199254740993');
  assert.equal(normalized.text, '');
  assert.deepEqual(normalized.details.media, {
    type: 'photo', id: '9007199254740996', spoiler: false, ttlSeconds: null,
    sizes: [{ width: 200, height: 300, size: 123 }],
  });
});

test('skips private dialogs and service updates', () => {
  assert.equal(normalizeMessage('primary', message({ peerId: user })), null);
  const service = new Api.MessageService({
    id: 38, date: 1700000000, peerId: group, action: new Api.MessageActionPinMessage({}),
  });
  assert.equal(normalizeMessage('primary', service), null);
});

test('rejects startup when all saved sessions are invalid and omits the session from logs', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  await assert.rejects(startTelegram({
    apiId: 12345,
    apiHash: 'x'.repeat(32),
    accounts: [{ name: 'invalid-account', session: 'bad-session' }],
    onMessage() {},
  }), /no telegram account/i);
  const logged = warnings.mock.calls.flatMap(call => call.arguments).join(' ');
  assert.match(logged, /invalid-account/);
  assert.doesNotMatch(logged, /bad-session/);
});

test('an empty account list starts and stops without Telegram credentials', async () => {
  const stop = await startTelegram({ accounts: [], onMessage() {} });
  await stop();
});

test('skips empty and repeated session strings before connecting', async (t) => {
  const connect = t.mock.method(TelegramClient.prototype, 'connect', async () => {});
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  const session = fakeSession(3);
  const stop = await startTelegram({
    apiId: 12345, apiHash: 'x'.repeat(32), onMessage() {},
    accounts: [{ name: 'empty', session: '' }, { name: 'first', session }, { name: 'copy', session }],
  });
  try {
    assert.equal(connect.mock.callCount(), 1);
    const logged = warnings.mock.calls.flatMap(call => call.arguments).join(' ');
    assert.match(logged, /"empty"/);
    assert.match(logged, /"copy"/);
    assert.equal(logged.includes(session), false);
  } finally {
    await stop();
  }
});

test('holds early messages until identity is verified and settles callbacks for discarded accounts', async (t) => {
  const release = Promise.withResolvers();
  const early = [];
  let connections = 0;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    this.testAccountIndex = connections++;
    for (const [, listener] of this.listEventHandlers()) {
      early.push(listener({ message: message() }));
    }
    await release.promise;
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async function () {
    if (this.testAccountIndex === 2) throw new Error('revoked');
    return new Api.User({ id: 62n });
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  const messages = [];
  const starting = startTelegram({
    apiId: 12345, apiHash: 'x'.repeat(32),
    accounts: ['first', 'duplicate', 'failed'].map((name, i) => ({ name, session: fakeSession(i + 1) })),
    onMessage(value) { messages.push(value); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 0);
  release.resolve();
  const stop = await starting;
  try {
    await Promise.all(early);
    assert.equal(early.length, 3);
    assert.deepEqual(messages.map(value => value.account), ['first']);
  } finally {
    await stop();
  }
});

test('two different sessions for one user keep one active listener and report the duplicate', async (t) => {
  const clients = [];
  t.mock.method(TelegramClient.prototype, 'connect', async function () { clients.push(this); });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  const stop = await startTelegram({
    apiId: 12345,
    apiHash: 'x'.repeat(32),
    accounts: [{ name: 'a', session: fakeSession(1) }, { name: 'b', session: fakeSession(2) }],
    onMessage() {},
  });
  try {
    assert.equal(clients.flatMap(client => client.listEventHandlers()).length, 1);
    assert.match(warnings.mock.calls.flatMap(call => call.arguments).join(' '), /duplicate/i);
  } finally {
    await stop();
  }
});

test('logs the account name when Telegram suspends an active session', async (t) => {
  let connected;
  t.mock.method(TelegramClient.prototype, 'connect', async function () { connected = this; });
  t.mock.method(TelegramClient.prototype, 'getMe', async function () {
    this._selfInputPeer = new Api.InputPeerUser({ userId: 62n, accessHash: 123n });
    return new Api.User({ id: 62n });
  });
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  const stop = await startTelegram({
    apiId: 12345, apiHash: 'x'.repeat(32), onMessage() {},
    accounts: [{ name: 'reader', session: fakeSession(1) }],
  });
  try {
    connected.updates._suspendAuthorization(Object.assign(new Error('sensitive error detail'), { errorMessage: 'SESSION_REVOKED' }));
    await new Promise(resolve => setImmediate(resolve));
    const logged = warnings.mock.calls.flatMap(call => call.arguments).join(' ');
    assert.match(logged, /"reader".*authorization/i);
    assert.doesNotMatch(logged, /sensitive error detail/);
  } finally {
    await stop();
  }
});

test('one invalid session leaves the other account running and shutdown drains its handler', async (t) => {
  let connected;
  t.mock.method(TelegramClient.prototype, 'connect', async function () { connected = this; });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 62n }));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  const work = Promise.withResolvers();
  const messages = [];
  const stop = await startTelegram({
    apiId: 12345,
    apiHash: 'x'.repeat(32),
    accounts: [{ name: 'invalid', session: 'invalid' }, { name: 'reader', session: fakeSession(3) }],
    onMessage(value) { messages.push(value); return work.promise; },
  });

  // A first passive channel update arriving before any dialog has been fetched.
  const broadcast = new Api.Updates({
    chats: [new Api.Channel({
      id: channel.channelId, accessHash: 12345n, broadcast: true, title: 'News',
      photo: new Api.ChatPhotoEmpty({}), date: 1700000000,
    })],
    users: [],
    seq: 1,
    date: 1700000000,
    updates: [new Api.UpdateNewChannelMessage({
      pts: 50, ptsCount: 1,
      message: message({ peerId: channel, post: true, fromId: undefined }),
    })],
  });
  connected.updateManager.start();
  connected.updateManager.state = { pts: 10, qts: 0, seq: 0, date: 1700000000 };
  connected.updateManager.receive(broadcast);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].account, 'reader');
  assert.equal(messages[0].chatId, '-1001987654321');
  assert.equal(messages[0].senderId, null);
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  work.resolve();
  await stopping;
  connected.updateManager.receive(broadcast);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 1);
});

test('a successful data RPC makes its queued health probe redundant', async t => {
  let client;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    client = this;
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 123n }));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const calls = t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    entered.resolve();
    return gate.promise;
  });
  const monitor = createTelegramMonitor({ ...monitorOptions, shouldRead: () => false,
    unreadWaits: { remaining: async () => 0 }, requestSchedule: { globalGapMs: 0, accountGapMs: 0 },
    supervision: { probeMs: 60000, maxFailures: 2, staleMs: 100 } });
  t.after(() => monitor.stop());
  await monitor.connect({ name: 'work', session: fakeSession(1) });
  const health = monitor.healthFor('work');
  health.lastRequest = 0;
  const data = client.invoke(new Api.messages.GetFullChat({ chatId: 12n }));
  await entered.promise;
  const probe = monitor.probe('work');
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve(true);
  await data;
  assert.equal(await probe, 'online');
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(health.probeFailures, 0);
  assert.equal(health.rpc.summary().usage.probes, 0);
});
