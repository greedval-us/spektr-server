import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { createRequestScheduler } from '../src/telegram/request-scheduler.js';
import { ScheduledTelegramClient } from '../src/telegram/scheduled-client.js';
import { createUnreadHistory } from '../src/modules/matches/infrastructure/telegram/unread-history.js';

const channel = new Api.Channel({ id: 333n, accessHash: 7n, broadcast: true, hasLink: true, date: 1 });
const group = new Api.Channel({ id: 777n, accessHash: 8n, megagroup: true, date: 1 });
const other = new Api.Channel({ id: 888n, accessHash: 9n, megagroup: true, date: 1 });
const id = utils.getPeerId;

function dialog(entity, unread = 1) {
  return new Api.Dialog({ peer: utils.getPeer(entity), readInboxMaxId: 40, topMessage: 40 + unread, unreadCount: unread });
}

// Exercise Teleproto's internal getMessages -> invoke calls and the production account queue.
// Hold the slot immediately ahead of the chosen RPC until the operator pauses the chat.
async function scheduledScan(t, { method, pauseChat, dialogs, history, discussionStore, historyStore, gateFailure }) {
  const client = new ScheduledTelegramClient(new StringSession(''), 123, 'x'.repeat(32),
    { floodSleepThreshold: 0, baseLogger: new Logger('none') });
  const sent = [];
  const errors = [];
  const postponed = [];
  const chats = [channel, group, other];
  t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    if (request instanceof Api.messages.GetDialogs) return new Api.messages.Dialogs({ dialogs, chats, users: [], messages: [] });
    if (request instanceof Api.channels.GetFullChannel) return { fullChat: { id: channel.id, linkedChatId: group.id }, chats };
    const peer = request.channel ?? request.peer;
    sent.push([request.className, id(peer)]);
    if (request instanceof Api.messages.GetHistory) {
      return new Api.messages.Messages({ messages: history(peer), chats, users: [] });
    }
    if (request instanceof Api.channels.ReadHistory || request instanceof Api.messages.ReadDiscussion) return true;
    throw new Error('Unexpected request ' + request.className);
  });
  const waits = { remaining: async () => 0, async postpone(userId, seconds) { postponed.push([userId, seconds]); } };
  const forAccount = createRequestScheduler(waits, { globalGapMs: 0, accountGapMs: 0 });
  const schedule = forAccount('923', new AbortController().signal, (name, error) => errors.push([name, error]));
  const release = Promise.withResolvers();
  const occupied = Promise.withResolvers();
  client.scheduleRequest = (...args) => {
    if (args[2] !== method) return schedule(...args);
    client.scheduleRequest = schedule;
    const preceding = schedule(() => {
      occupied.resolve();
      return release.promise;
    }, undefined, 'messages.CheckChatInvite');
    if (gateFailure) void assert.rejects(preceding, { code: 'RESOURCE_EXHAUSTED' });
    return schedule(...args);
  };
  let paused;
  const scan = createUnreadHistory(client, { userId: '923', discussionStore, historyStore, canReadChat: chatId => chatId !== paused });
  const running = scan({ isActive: () => true, pause: () => undefined, processMessage() {} });
  await Promise.race([occupied.promise, running.then(() => assert.fail('RPC was never queued'))]);
  paused = id(pauseChat);
  if (gateFailure) release.reject(gateFailure);
  else release.resolve();
  return { running, sent, errors, postponed };
}

test('manual checks raise the chosen chat while other history and deferred reads keep their priority', async () => {
  const priorities = [];
  const client = {
    withDispatchCheck(check, run, priority) {
      check();
      priorities.push(priority);
      return run();
    },
    invoke: async () => new Api.messages.Dialogs({ dialogs: [dialog(other), dialog(group)], chats: [other, group], users: [], messages: [] }),
    getMessages: async (peer, options) => [new Api.Message({ id: options.ids?.[0] ?? 41, peerId: utils.getPeer(peer), date: 10 })],
  };
  const historyStore = {
    snapshot: async () => ({ startedAt: 1, visitors: [], cursors: new Map([group, other].map(chat => [id(chat) + ':0', 40])) }),
    deferred: { due: async () => [{ chatId: id(other), messageId: 3, edited: true }], async settle() {} },
    async advance() {},
  };
  const health = { takeRequests: () => new Set([id(group)]), chat() {}, progress() {}, recordSweep() {} };
  const scan = createUnreadHistory(client, { historyStore, health });
  await scan({ isActive: () => true, pause() {}, async processMessage() {} });
  assert.deepEqual(priorities, ['interactive', 'interactive', 'retry', 'messages']);
});

test('pausing a queued edit prevents dispatch and preserves the attempt budget', async t => {
  const settled = [];
  const historyStore = {
    snapshot: async () => ({ startedAt: 1, visitors: [], cursors: new Map([[id(group) + ':0', 40]]) }),
    deferred: { due: async () => [{ chatId: id(group), messageId: 3, edited: true }],
      settle: async (_, item, result) => settled.push(result) },
  };
  const { running, sent, errors } = await scheduledScan(t, { method: 'channels.GetMessages',
    pauseChat: group, dialogs: [dialog(group, 0)], historyStore });
  await running;
  assert.deepEqual(sent, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(settled, [null]);
});

test('a pause while queued preserves the account-wide flood deadline from the preceding RPC', async t => {
  const gateFailure = Object.assign(new Error(), { errorMessage: 'FLOOD_WAIT_120' });
  const result = await scheduledScan(t, { method: 'messages.GetHistory', pauseChat: group, gateFailure,
    dialogs: [dialog(group), dialog(other)] });
  await assert.rejects(result.running, { code: 'RESOURCE_EXHAUSTED', managedWait: true, retryAfterSeconds: 120 });
  assert.deepEqual(result.sent, []);
  assert.deepEqual(result.errors, [['messages.CheckChatInvite', gateFailure]]);
  assert.deepEqual(result.postponed, [['923', 120]]);
});

for (const method of ['messages.GetHistory', 'channels.ReadHistory']) {
  test(`pausing a chat in the account queue cancels ${method} and leaves the next chat running`, async t => {
    const { running, sent, errors } = await scheduledScan(t, { method, pauseChat: group, dialogs: [dialog(group), dialog(other)],
      history: peer => [new Api.Message({ id: 41, date: 10, peerId: utils.getPeer(peer), message: 'text' })] });
    await running;
    assert.deepEqual(errors, []);
    assert.deepEqual(sent, [
      ...(method === 'channels.ReadHistory' ? [['messages.GetHistory', id(group)]] : []),
      ['messages.GetHistory', id(other)], ['channels.ReadHistory', id(other)],
    ]);
  });
}

for (const [method, pauseChat] of [['messages.GetHistory', channel], ['messages.ReadDiscussion', group]]) {
  test(`pausing one side of a linked discussion cancels queued ${method} and keeps the cursor`, async t => {
    const advanced = [];
    const published = Math.floor(Date.now() / 1000) - 60;
    const peerId = utils.getPeer(group);
    const fromId = utils.getPeer(channel);
    const { running, sent, errors } = await scheduledScan(t, { method, pauseChat, dialogs: [dialog(channel, 0)], history: () => [
      new Api.Message({ id: 42, date: published + 2, peerId, message: 'comment',
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 41 }) }),
      new Api.Message({ id: 41, date: published, peerId, fromId,
        fwdFrom: new Api.MessageFwdHeader({ date: published, savedFromPeer: fromId, savedFromMsgId: 9 }) }),
    ], discussionStore: { open: async () => ({ startedAt: 10, cursor: 40 }), advance: page => advanced.push(page.cursor) } });
    await running;
    assert.deepEqual(errors, []);
    assert.deepEqual(sent, method === 'messages.GetHistory' ? [] : [['messages.GetHistory', id(group)]]);
    assert.deepEqual(advanced, []);
  });
}
