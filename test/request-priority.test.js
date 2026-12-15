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
