import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { createTelegramMonitor, normalizeMessage, startTelegram } from '../src/telegram/client.js';

const group = new Api.PeerChat({ chatId: 7654321n });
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

test('runtime connects share a client per name and key, including concurrent requests', async (t) => {
  const connect = t.mock.method(TelegramClient.prototype, 'connect', async () => {});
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
  assert.deepEqual(normalizeMessage('primary', message()), {
    account: 'primary',
    chatId: '-7654321',
    messageId: '37',
    senderId: '9007199254740993',
    text: 'текст',
    sentAt: new Date('2023-11-14T22:13:20.000Z'),
  });
});

test('keeps channel posts when Telegram supplies only a display signature', () => {
  const post = message({ peerId: channel, post: true, fromId: undefined, postAuthor: 'editor' });
  const normalized = normalizeMessage('channel-reader', post);
  assert.equal(normalized.chatId, '-1001987654321');
  assert.equal(normalized.senderId, null);
  assert.equal(normalized.text, 'текст');
});

test('messages sent on behalf of a channel have no user ID', () => {
  assert.equal(normalizeMessage('primary', message({ fromId: channel })).senderId, null);
});

test('a zero sender ID cannot match a user rule', () => {
  const sender = new Api.PeerUser({ userId: 0n });
  assert.equal(normalizeMessage('primary', message({ fromId: sender })).senderId, null);
});

test('media without a caption keeps its user ID for matching', () => {
  const photo = message({ peerId: channel, message: '', media: new Api.MessageMediaPhoto({}) });
  const normalized = normalizeMessage('primary', photo);
  assert.equal(normalized.senderId, '9007199254740993');
  assert.equal(normalized.text, '');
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
