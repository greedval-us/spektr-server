import { createUnreadHistory } from '../src/modules/matches/infrastructure/telegram/unread-history.js';
import { startUnreadReader } from '../src/modules/matches/infrastructure/telegram/unread-reader.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Api, Logger, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { createRequestScheduler } from '../src/telegram/request-scheduler.js';
import { ScheduledTelegramClient } from '../src/telegram/scheduled-client.js';
import { createAccountAdapter } from '../src/telegram/account.js';

const scheduler = (waits = {}) => createRequestScheduler({ remaining: async () => 0, ...waits },
  { globalGapMs: 0, accountGapMs: 0 });

function connection(schedule) {
  const client = new ScheduledTelegramClient(new StringSession(''), 123, 'x'.repeat(32),
    { baseLogger: new Logger('none') });
  client.scheduleRequest = schedule;
  return client;
}

const chat = (chatId = 12n) => new Api.messages.GetFullChat({ chatId });

test('one account orders waiting requests by purpose, preserving FIFO ties and probe priority', async () => {
  const schedule = scheduler()('1', new AbortController().signal);
  const gate = Promise.withResolvers();
  const order = [];
  const submit = (label, priority) => schedule(async () => order.push(label), undefined,
    label === 'probe' ? 'updates.GetState' : 'messages.GetHistory', undefined, priority);
  const pending = [schedule(() => gate.promise, undefined, 'messages.GetHistory'),
    submit('retry', 'retry'), submit('history', 'background'), submit('first', 'live'),
    submit('manual', 'interactive'), submit('probe'), submit('second', 'live')];
  assert.deepEqual(order, []);
  gate.resolve();
  await Promise.all(pending);
  assert.deepEqual(order, ['probe', 'manual', 'first', 'second', 'retry', 'history']);
});

test('continuous manual traffic cannot starve history or retry requests', async () => {
  const schedule = scheduler()('1', new AbortController().signal);
  const gate = Promise.withResolvers();
  const order = [];
  const submit = priority => schedule(async () => order.push(priority), undefined, 'messages.GetHistory', undefined, priority);
  const pending = [schedule(() => gate.promise, undefined, 'messages.GetHistory'), submit('retry'), submit('background'),
    ...Array.from({ length: 20 }, () => submit('interactive'))];
  gate.resolve();
  await Promise.all(pending);
  assert.equal(order.indexOf('retry'), 4);
  assert.equal(order.indexOf('background'), 9);
});

test('opening a card promotes the same pending group read, even when the scan is paused', async t => {
  const schedule = scheduler()('1', new AbortController().signal);
  const client = connection(schedule);
  const gate = Promise.withResolvers();
  const active = schedule(() => gate.promise, undefined, 'messages.GetDialogs');
  const sent = [];
  t.mock.method(TelegramClient.prototype, 'invoke', async rpc => {
    sent.push(rpc.chatId.toString());
    return { chats: [new Api.Chat({ id: rpc.chatId, title: 'group' })],
      fullChat: new Api.ChatFull({ id: rpc.chatId, about: 'details' }) };
  });
  const account = createAccountAdapter({ client, userId: '1' }, { requireActive() {} });
  const earlier = client.invoke(chat(11n));
  let paused = false;
  const history = client.withDispatchCheck(() => { if (paused) throw Error('paused'); }, () => client.invoke(chat()));
  const card = account.getMembershipDetails('-12');
  await nextTurn();
  paused = true;
  const stopped = assert.rejects(history, /paused/);
  gate.resolve();
  assert.equal((await card).description, 'details');
  await Promise.all([active, earlier, stopped]);
  assert.deepEqual(sent, ['12', '11']);
});

test('a manual refresh promotes pagination already queued by Teleproto', async t => {
  const schedule = scheduler()('1', new AbortController().signal);
  const client = connection(schedule);
  const gate = Promise.withResolvers();
  const active = schedule(() => gate.promise, undefined, 'updates.GetState');
  const sent = [];
  t.mock.method(TelegramClient.prototype, 'invoke', async rpc => {
    sent.push(rpc.className);
    return new Api.messages.Dialogs({ chats: [], users: [], messages: [], dialogs: [] });
  });
  const account = createAccountAdapter({ client, userId: '1' }, { requireActive() {} });
  let requested = false;
  const background = client.invoke(chat());
  const scan = account.listMemberships(() => requested);
  await nextTurn();
  requested = true;
  gate.resolve();
  await Promise.all([active, scan, background]);
  assert.deepEqual(sent, ['messages.GetDialogs', 'messages.GetFullChat']);
});

test('identical reads share the active RPC per client and release it on settlement', async t => {
  const forAccount = scheduler();
  const first = connection(forAccount('1', new AbortController().signal));
  const second = connection(forAccount('2', new AbortController().signal));
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => { started.resolve(); return gate.promise; });
  const controller = new AbortController();
  const one = first.invoke(chat(), undefined, { abortSignal: controller.signal });
  await started.promise;
  const two = first.invoke(chat());
  const other = second.invoke(chat());
  await nextTurn();
  const cancelled = assert.rejects(one, { name: 'AbortError' });
  controller.abort();
  gate.resolve('result');
  await cancelled;
  assert.deepEqual(await Promise.all([two, other]), ['result', 'result']);
  assert.equal(send.mock.callCount(), 2);
  await first.invoke(chat());
  assert.equal(send.mock.callCount(), 3);
});

test('when the last subscriber cancels, the queued read releases its slot for a new call', async t => {
  const schedule = createRequestScheduler({ remaining: async () => 0 },
    { globalGapMs: 0, accountGapMs: 0, maxQueued: 1 })('1', new AbortController().signal);
  const client = connection(schedule);
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => 'fresh');
  const gate = Promise.withResolvers();
  const active = schedule(() => gate.promise, undefined, 'messages.GetDialogs');
  const controllers = [new AbortController(), new AbortController()];
  const pending = controllers.map(({ signal }) => assert.rejects(
    client.invoke(chat(), undefined, { abortSignal: signal }), { name: 'AbortError' }));
  await nextTurn();
  for (const controller of controllers) controller.abort();
  const fresh = client.invoke(chat());
  gate.resolve();
  await Promise.all([active, ...pending]);
  assert.equal(await fresh, 'fresh');
  assert.equal(send.mock.callCount(), 1);
});

test('a shared RPC is never sent when all callers pause before dispatch', async t => {
  const schedule = scheduler()('1', new AbortController().signal);
  const client = connection(schedule);
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => true);
  const gate = Promise.withResolvers();
  const active = schedule(() => gate.promise, undefined, 'messages.GetDialogs');
  let paused = false;
  const callers = ['history', 'replay'].map(name => assert.rejects(client.withDispatchCheck(() => {
    if (paused) throw Error(name);
  }, () => client.invoke(chat())), { message: name }));
  await nextTurn();
  paused = true;
  gate.resolve();
  await Promise.all([active, ...callers]);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(await client.invoke(chat()), true);
  assert.equal(send.mock.callCount(), 1);
});

test('one shared channel read honors independent permission checks at delivery', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const gate = Promise.withResolvers();
  const send = t.mock.method(TelegramClient.prototype, 'invoke', () => gate.promise);
  const read = () => client.invoke(new Api.channels.GetFullChannel({
    channel: new Api.InputChannel({ channelId: 9n, accessHash: 12n }),
  }));
  let paused = false;
  const rejected = assert.rejects(client.withDispatchCheck(() => {
    if (paused) throw Error('paused');
  }, read), /paused/);
  const card = read();
  await nextTurn();
  assert.equal(send.mock.callCount(), 1);
  paused = true;
  gate.resolve('details');
  await rejected;
  assert.equal(await card, 'details');
  assert.equal(send.mock.callCount(), 1);
});

test('a failed lookup does not poison the next attempt or duplicate error reporting', async t => {
  const report = t.mock.fn();
  const client = connection(scheduler()('1', new AbortController().signal, report));
  let calls = 0;
  t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    if (++calls === 1) throw Error('transient');
    return 'recovered';
  });
  await Promise.all([1, 2].map(() => assert.rejects(client.invoke(chat()), /transient/)));
  assert.equal(await client.invoke(chat()), 'recovered');
  assert.equal(calls, 2);
  assert.equal(report.mock.callCount(), 1);
});

test('shared reads report one flood wait and no priority can bypass it', async t => {
  const postpone = t.mock.fn(async () => undefined);
  const report = t.mock.fn();
  const client = connection(scheduler({ postpone })('1', new AbortController().signal, report));
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    throw Object.assign(Error(), { errorMessage: 'FLOOD_WAIT_120' });
  });
  const errors = await Promise.allSettled([client.invoke(chat()), client.invoke(chat())]);
  assert.equal(errors[0].status, 'rejected');
  assert.equal(errors[1].reason, errors[0].reason);
  await assert.rejects(client.withDispatchCheck(() => {}, () => client.invoke(chat(3n)), 'interactive'),
    { code: 'RESOURCE_EXHAUSTED' });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(postpone.mock.callCount(), 1);
  assert.equal(report.mock.callCount(), 1);
});

test('concurrent username lookups share one RPC but a later lookup sees reassignment', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  let channelId = 41n;
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    assert.ok(request instanceof Api.contacts.ResolveUsername);
    return new Api.PeerChannel({ channelId });
  });
  const resolve = username => client.invoke(new Api.contacts.ResolveUsername({ username }));
  const results = await Promise.all([resolve('example'), resolve('example'), resolve('other')]);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(String(results[0].channelId), '41');
  channelId = 42n;
  assert.equal(String((await resolve('example')).channelId), '42');
  assert.equal(send.mock.callCount(), 3);
});

test('concurrent SDK channel misses share only identical identifiers and access hashes', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    assert.ok(request instanceof Api.channels.GetChannels);
    return { chats: [new Api.Channel({ id: request.id[0].channelId, accessHash: 15n })] };
  });
  const resolve = () => client.getInputEntity(new Api.PeerChannel({ channelId: 42n }));
  const [first, second] = await Promise.all([resolve(), resolve(), client.invoke(new Api.channels.GetChannels({
    id: [new Api.InputChannel({ channelId: 42n, accessHash: 12n })],
  }))]);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(String(first.accessHash), '15');
  assert.equal(String(second.channelId), '42');
});

test('writes and reads with different arguments, access hashes, DCs or timeouts stay separate', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => true);
  const channel = accessHash => new Api.InputChannel({ channelId: 9n, accessHash });
  const full = hash => new Api.channels.GetFullChannel({ channel: channel(hash) });
  const leave = () => new Api.channels.LeaveChannel({ channel: channel(1n) });
  await Promise.all([client.invoke(chat()), client.invoke(chat(22n)), client.invoke(chat(), 2),
    client.invoke(chat(), undefined, { timeout: 10 }), client.invoke(full(1n)), client.invoke(full(2n)),
    client.invoke(leave()), client.invoke(leave())]);
  assert.equal(send.mock.callCount(), 8);
});

const dialogs = (offsetId = 0, limit = 100) => new Api.messages.GetDialogs({
  offsetPeer: new Api.InputPeerEmpty(), offsetDate: 0, offsetId, limit, hash: 0n, excludePinned: false,
});

test('SDK iteration and history share a page but never share mutable messages or a completed result', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const gate = Promise.withResolvers();
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    await gate.promise;
    const peer = new Api.PeerChat({ chatId: 42n });
    return new Api.messages.Dialogs({ users: [], chats: [new Api.Chat({ id: 42n, title: 'Test',
      photo: new Api.ChatPhoto({ photoId: 1n, dcId: 2, strippedThumb: Buffer.from([7]) }),
      participantsCount: 1, date: 1, version: 1 })],
      dialogs: [new Api.Dialog({ peer, topMessage: 7, notifySettings: new Api.PeerNotifySettings({}) })],
      messages: [new Api.Message({ peerId: peer, id: 7, date: 100, message: 'original' })] });
  });
  const first = client.invoke(dialogs());
  await nextTurn();
  const extra = client.invoke(dialogs());
  const second = client.iterDialogs({ includeCommunities: true })[Symbol.asyncIterator]().next();
  await nextTurn();
  gate.resolve();
  const [page, item, third] = await Promise.all([first, second, extra]);
  item.value.entity.photo.strippedThumb[0] = 99;
  assert.equal(third.chats[0].photo.strippedThumb[0], 7);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(item.value.message.id, 7);
  assert.ok(item.value.message instanceof Api.Message);
  assert.notEqual(page.messages[0], item.value.message);
  item.value.message.message = 'changed';
  assert.equal(page.messages[0].message, 'original');
  assert.equal(page.messages[0]._client, undefined);
  await client.invoke(dialogs());
  assert.equal(send.mock.callCount(), 2);
});

test('different accounts, cursors and page sizes stay separate and cancellation leaves a peer subscribed', async t => {
  const schedule = scheduler();
  const a = connection(schedule('1', new AbortController().signal));
  const b = connection(schedule('2', new AbortController().signal));
  const gate = Promise.withResolvers();
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => gate.promise);
  const controller = new AbortController();
  const cancelled = a.invoke(dialogs(), undefined, { abortSignal: controller.signal });
  const others = [a.invoke(dialogs()), b.invoke(dialogs()), a.invoke(dialogs(1)), a.invoke(dialogs(0, 50))];
  await nextTurn();
  controller.abort();
  gate.resolve(new Api.messages.Dialogs({ dialogs: [], chats: [], users: [], messages: [] }));
  await assert.rejects(cancelled, { name: 'AbortError' });
  await Promise.all(others);
  assert.equal(send.mock.callCount(), 4);
});

test('consecutive dialog timeouts delay queued pages only, then success resets the delay', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const create = scheduler();
  const a = create('1', new AbortController().signal);
  const b = create('2', new AbortController().signal);
  const method = 'messages.GetDialogs';
  const timeout = () => { throw Object.assign(Error(), { name: 'TimeoutError' }); };
  const delays = [2000, 4000, 8000, 16000, 30000, 30000, 2000];
  const first = a(timeout, undefined, method);
  for (const [i, delay] of delays.entries()) {
    const recover = i >= delays.length - 2;
    const send = t.mock.fn(async () => recover ? 'page' : timeout());
    const pending = a(send, undefined, method);
    const settled = recover ? pending : assert.rejects(pending, { name: 'TimeoutError' });
    if (!i) await assert.rejects(first);
    await nextTurn();
    assert.equal(send.mock.callCount(), 0);
    await Promise.all([a(async () => true, undefined, 'messages.GetHistory'), b(async () => true, undefined, method)]);
    t.mock.timers.tick(delay - 1);
    await nextTurn();
    assert.equal(send.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await settled;
    assert.equal(send.mock.callCount(), 1);
    if (i === delays.length - 2) await assert.rejects(a(timeout, undefined, method));
  }
});

test('one shared timeout counts once and a cancelled delayed page never dispatches', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const client = connection(scheduler()('1', new AbortController().signal));
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    if (send.mock.callCount() === 0) throw { errorMessage: 'TIMEOUT', code: 500 };
    return new Api.messages.Dialogs({ dialogs: [], messages: [], chats: [], users: [] });
  });
  await Promise.all([assert.rejects(client.invoke(dialogs())), assert.rejects(client.invoke(dialogs()))]);
  const controller = new AbortController();
  const cancelled = client.invoke(dialogs(9), undefined, { abortSignal: controller.signal });
  const retry = client.invoke(dialogs(0, 50));
  await nextTurn();
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  t.mock.timers.tick(1999);
  await nextTurn();
  assert.equal(send.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await retry;
  assert.equal(send.mock.callCount(), 2);
  assert.equal(send.mock.calls[1].arguments[0].limit, 50);
});

test('a late caller during timeout reporting gets a fresh RPC after backoff', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const reporting = Promise.withResolvers();
  const client = connection(scheduler()('1', new AbortController().signal, () => reporting.promise));
  let attempts = 0;
  t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    if (++attempts === 1) throw Object.assign(Error(), { name: 'TimeoutError' });
    return new Api.messages.Dialogs({ dialogs: [], messages: [], chats: [], users: [] });
  });
  const failed = assert.rejects(client.invoke(dialogs()), { name: 'TimeoutError' });
  await nextTurn();
  const later = client.invoke(dialogs()).catch(error => error);
  await nextTurn();
  reporting.resolve();
  await failed;
  t.mock.timers.tick(2000);
  assert.ok(await later instanceof Api.messages.Dialogs);
  assert.equal(attempts, 2);
});

test('clock rollback cannot strand a dialog behind an expired delay', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const schedule = scheduler()('1', controller.signal);
  const method = 'messages.GetDialogs';
  await assert.rejects(schedule(async () => { throw { code: 'ETIMEDOUT' }; }, undefined, method));
  const send = t.mock.fn(async () => true);
  const page = schedule(send, undefined, method).catch(() => false);
  await nextTurn();
  t.mock.method(Date, 'now', () => 1000);
  elapsed = 2000;
  t.mock.timers.tick(2000);
  await nextTurn();
  assert.equal(send.mock.callCount(), 1);
  assert.equal(await page, true);
});

test('priority evaluation cancelling an earlier task cannot dispatch a delayed dialog early', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const a = scheduler()('1', new AbortController().signal);
  const controller = new AbortController();
  const method = 'messages.GetDialogs';
  const failed = a(async () => { throw { code: 'ETIMEDOUT' }; }, undefined, method);
  const cancelled = assert.rejects(a(async () => assert.fail(), controller.signal, 'messages.GetHistory'),
    { name: 'AbortError' });
  const active = a(async () => true, undefined, 'messages.GetHistory', undefined, () => {
    controller.abort();
    return 'interactive';
  });
  const send = t.mock.fn(async () => true);
  const delayed = a(send, undefined, method);
  await assert.rejects(failed);
  await nextTurn();
  assert.equal(send.mock.callCount(), 0);
  t.mock.timers.tick(2000);
  await Promise.all([cancelled, active, delayed]);
});

test('a failing priority hint cannot strand a shared dialog or bypass dispatch checks', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => true);
  const broken = () => { throw Error('stale priority'); };
  await assert.rejects(client.withDispatchCheck(() => { throw Error('paused'); },
    () => client.invoke(dialogs()), broken), /paused/);
  assert.equal(await client.invoke(dialogs()), true);
  assert.equal(send.mock.callCount(), 1);
});

test('stopping a reader detaches from queued GetDialogs while another subscriber can finish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = scheduler()('1', new AbortController().signal);
  const client = connection(schedule);
  const gate = Promise.withResolvers();
  const active = schedule(() => gate.promise, undefined, 'messages.GetHistory');
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () =>
    new Api.messages.Dialogs({ dialogs: [], users: [], chats: [], messages: [] }));
  const shared = t.mock.fn();
  client.onSharedRead = shared;
  const reader = startUnreadReader({ userId: '1', isActive: () => true,
    scan: createUnreadHistory(client), processMessage: assert.fail, waits: { remaining: async () => 0 },
    schedule: { sweepMs: 60000, minimumSweepGapMs: 1000, retryMs: 30000, requestGapMs: 0 } });
  t.mock.timers.tick(0);
  await nextTurn();
  const other = client.invoke(dialogs());
  await nextTurn();
  let stopped = false;
  const stop = reader.stop().then(() => { stopped = true; });
  await nextTurn();
  try {
    assert.equal(shared.mock.callCount(), 1);
    assert.equal(stopped, true);
    assert.equal(send.mock.callCount(), 0);
  } finally {
    gate.resolve();
    await Promise.all([stop, active, other]);
  }
  assert.equal(send.mock.callCount(), 1);
});

test('transient dialog failures share backoff across RPC and transport errors', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const schedule = scheduler()('1', new AbortController().signal);
  const method = 'messages.GetDialogs';
  const errors = [{ code: 500, errorMessage: 'RPC_CALL_FAIL' },
    Error('Connection to private.example timed out after 10s'), { cause: { code: 'ECONNRESET' } }];
  let delay = 0;
  for (const error of [...errors, undefined]) {
    const send = t.mock.fn(async () => { if (error) throw error; });
    const call = schedule(send, undefined, method);
    const done = error ? assert.rejects(call, reason => reason === error) : call;
    if (delay) {
      await nextTurn();
      t.mock.timers.tick(delay - 1);
      await nextTurn();
      assert.equal(send.mock.callCount(), 0);
      t.mock.timers.tick(1);
    }
    await done;
    assert.equal(send.mock.callCount(), 1);
    delay = delay * 2 || 2000;
  }
});

test('simultaneous SDK history, reply and ID reads share only matching calls with independent messages', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const peer = new Api.InputPeerChannel({ channelId: 42n, accessHash: 7n });
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async () => {
    await nextTurn();
    const messages = [8, 7].map(id => new Api.Message({
      peerId: new Api.PeerChannel({ channelId: 42n }), id, date: 100, message: 'original',
    }));
    return new Api.messages.ChannelMessages({ pts: 1, count: 2, messages, users: [], chats: [], topics: [] });
  });
  for (const options of [{ limit: 2 }, { replyTo: 4, limit: 2 }, { ids: [8, 7] }]) {
    const load = () => client.getMessages(peer, options);
    const before = send.mock.callCount();
    const [a, b] = await Promise.all([load(), load()]);
    assert.equal(send.mock.callCount() - before, 1);
    assert.deepEqual(Array.from(b, row => row.id), [8, 7]);
    assert.ok(b[0] instanceof Api.Message);
    a[0].message = 'changed';
    assert.equal(b[0].message, 'original');
    await load();
    assert.equal(send.mock.callCount() - before, 2);
  }
  const load = options => client.getMessages(peer, { limit: 2, ...options });
  await Promise.all([load({ offsetId: 10 }), load({ offsetId: 11 }), load({ replyTo: 4 }), load({ replyTo: 5 }),
    load({ ids: [7, 8] }), load({ ids: [8, 7] })]);
  assert.equal(send.mock.callCount(), 12);
});

test('forum topics and basic chat message batches isolate mutable responses and respect pagination', async t => {
  const client = connection(scheduler()('1', new AbortController().signal));
  const send = t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    await nextTurn();
    const page = { messages: [new Api.MessageEmpty({ id: 7 })], chats: [], users: [], topics: [] };
    return request instanceof Api.messages.GetForumTopics
      ? new Api.messages.ForumTopics({ ...page, count: 0, pts: 1 }) : new Api.messages.Messages(page);
  });
  const topics = offsetTopic => client.invoke(new Api.messages.GetForumTopics({
    peer: new Api.InputPeerChannel({ channelId: 42n, accessHash: 7n }), offsetTopic, offsetDate: 0, offsetId: 0, limit: 100,
  }));
  const messages = () => client.invoke(new Api.messages.GetMessages({ id: [new Api.InputMessageID({ id: 7 })] }));
  const [a, b, c, d] = await Promise.all([topics(0), topics(0), messages(), messages(), topics(1)]);
  assert.equal(send.mock.callCount(), 3);
  a.messages.pop();
  c.messages[0].id = 9;
  assert.equal(b.messages[0].id, 7);
  assert.equal(d.messages[0].id, 7);
});

test('a queued probe uses its reserved slot even when it arrived before regular work', async () => {
  const schedule = createRequestScheduler({ remaining: async () => 0 },
    { globalGapMs: 0, accountGapMs: 0, maxQueued: 1 })('1', new AbortController().signal);
  const gate = Promise.withResolvers();
  const running = schedule(() => gate.promise, undefined, 'messages.GetHistory');
  const probe = schedule(async () => true, undefined, 'updates.GetState');
  const pending = schedule(async () => true, undefined, 'messages.GetDialogs');
  gate.resolve();
  await Promise.all([running, probe, pending]);
});

test('queued dialog pages share a single backoff timer until earlier work arrives', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const schedule = scheduler()('1', new AbortController().signal);
  const method = 'messages.GetDialogs';
  await assert.rejects(schedule(async () => { throw { errorMessage: 'TIMEOUT' }; }, undefined, method));
  const timer = t.mock.method(globalThis, 'setTimeout');
  const pages = Array.from({ length: 8 }, () => schedule(async () => true, undefined, method));
  await nextTurn();
  assert.equal(timer.mock.callCount(), 1);
  await schedule(async () => true, undefined, 'messages.GetHistory');
  await nextTurn();
  t.mock.timers.tick(2000);
  await Promise.all(pages);
});

test('persistent GetDialogs RPC failures slow only that method and recover after one good page', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const schedule = scheduler()('1', new AbortController().signal);
  const method = 'messages.GetDialogs';
  const fail = async () => { throw { code: 500, errorMessage: 'RPC_CALL_FAIL' }; };
  await assert.rejects(schedule(fail, undefined, method));
  for (const delay of [2000,4000,8000,16000,32000,64000,120000]) {
    let started = false;
    const call = assert.rejects(schedule(() => { started = true; return fail(); }, undefined, method));
    await nextTurn();
    t.mock.timers.tick(delay - 1);
    await nextTurn();
    assert.equal(started,false);
    assert.equal(await schedule(async () => 'ok',undefined,'contacts.ResolveUsername'),'ok');
    t.mock.timers.tick(1);
    await call;
  }
  t.mock.timers.tick(120000);
  await schedule(async () => true,undefined,method);
  await schedule(async () => true,undefined,method);
});
