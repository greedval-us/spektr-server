import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createCapturePolicy } from '../src/capture/policy.js';
import { createCaptureService } from '../src/capture/service.js';
import { createMessageCollector } from '../src/collector.js';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { createRuleCatalog } from '../src/db/rule-catalog.js';

const identity = { accountName: 'reader', userId: '9007199254740993' };
const chat = { chatId: '-9007199254740997', title: 'Группа_100%', username: 'GroupNews', kind: 'group' };
const channel = { chatId: '-10023', title: 'Канал', username: '', kind: 'channel' };

test('paused peers and excluded rules skip reading message content', async () => {
  const account = identity.accountName;
  const userId = identity.userId;
  const capture = createCapturePolicy([
    { account, userId, chatId: chat.chatId, collectionId: '1', minPriority: 3 },
    { account, userId, chatId: channel.chatId, paused: true },
  ]);
  const collector = createMessageCollector({ capture, saveMessage: () => assert.fail('unexpected capture'),
    loadRules: async () => [
      { kind: 'phrase', value: 'тема', priority: 2, collectionId: '1' },
      { kind: 'phrase', value: 'слово', priority: 5, collectionId: '2' },
    ],
  });
  await collector.refreshRules();
  for (const chatId of [channel.chatId, chat.chatId]) {
    await collector.receive({ account, chatId, details: { sessionUserId: userId },
      get text() { assert.fail('unexpected text lookup'); } });
  }
});

test('a linked comment must satisfy both the group and the channel scenario', async () => {
  const account = identity.accountName;
  const userId = identity.userId;
  const message = { account, chatId: chat.chatId, text: 'тема', details: {
    sessionUserId: userId, discussion: { channelId: channel.chatId },
  } };
  for (const collectionId of ['1', '2']) {
    const capture = createCapturePolicy([
      { account, userId, chatId: chat.chatId, collectionId: '1', minPriority: 1 },
      { account, userId, chatId: channel.chatId, collectionId, minPriority: 4 },
    ]);
    const saved = [];
    const collector = createMessageCollector({ capture,
      loadRules: async () => [
        { kind: 'phrase', value: 'тема', priority: 1, collectionId: '1', ruleId: '1' },
        { kind: 'phrase', value: 'тема', priority: 4, collectionId: '1', ruleId: '2' },
        { kind: 'phrase', value: 'тема', priority: 5, collectionId: '2', ruleId: '3' },
      ],
      saveMessage: (_, matches) => saved.push(...matches.map(rule => rule.ruleId)),
    });
    await collector.refreshRules();
    await collector.receive(message);
    assert.deepEqual(saved, collectionId === '1' ? ['2'] : []);
  }
});

test('membership filters reject unsupported values before reading a snapshot', async () => {
  const store = createMembershipStore({});
  for (const args of [{ kind: 'user' }, { search: 'bad\0' }, { capture: 'other' }]) {
    await assert.rejects(store.list({ ...identity, ...args }), { code: 'INVALID_ARGUMENT' });
  }
});

test('chat scenarios select exact rule reasons, pause individual peers and survive snapshot refresh', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const schema = 'capture_test_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.href);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const memberships = createMembershipStore(pool);
  const publish = () => memberships.replace(identity.accountName, identity.userId, [channel, chat]);
  await publish();
  const list = filters => memberships.list({ ...identity, limit: 1, ...filters });
  for (const search of ['грУППа_', '@groupNEWS', '100%', chat.chatId]) {
    const page = await list({ search });
    assert.deepEqual(page.memberships.map(m => m.chatId), [chat.chatId]);
    assert.equal(page.nextBeforeId, '');
  }
  assert.equal((await list({ kind: 'channel' })).memberships[0].chatId, channel.chatId);
  const empty = await list({ kind: 'channel', search: 'группа' });
  assert.deepEqual(empty.memberships, []);
  assert.ok(empty.syncedAt);
  const service = createCaptureService(pool);
  const catalog = createRuleCatalog(pool);
  await catalog.saveCollection({ name: 'Темы' });
  const [{ id: collectionId }] = (await service.list()).collections;
  const scenario = { name: 'Важные темы', collectionId, minPriority: 4 };
  const { id } = await service.save(scenario);
  const chatIds = [chat.chatId, channel.chatId];
  const assign = args => service.assign({ ...identity, chatIds, paused: false, scenarioId: id, ...args });
  await assign();
  await publish();
  assert.equal((await service.list()).scenarios[0].usageCount, 2);
  assert.equal((await list({ capture: 'scenario' })).memberships[0].scenarioName, scenario.name);
  await assert.rejects(assign({ userId: '22' }), { code: 'ABORTED' });
  await assert.rejects(assign({ paused: true, chatIds: [chat.chatId, '-999'] }), { code: 'NOT_FOUND' });
  await assert.rejects(service.remove({ id }), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(catalog.deleteCollection({ id: collectionId }), { code: 'FAILED_PRECONDITION' });
  assert.equal((await list({ capture: 'paused' })).memberships.length, 0);

  const saved = [];
  const collector = createMessageCollector({ capture: service,
    loadRules: async () => [
      { kind: 'phrase', value: 'слово', priority: 4, collectionId, ruleId: '1' },
      { kind: 'phrase', value: 'тема', priority: 3, collectionId, ruleId: '2' },
      { kind: 'phrase', value: 'текст', priority: 7, collectionId: '99', ruleId: '3' },
    ],
    saveMessage: (_, matches) => saved.push(matches.map(rule => rule.ruleId)),
  });
  await collector.refreshRules();
  const message = { account: identity.accountName, chatId: chat.chatId, text: 'слово тема текст',
    details: { sessionUserId: identity.userId } };
  await collector.receive(message);
  await collector.receive({ ...message, details: { sessionUserId: '99' } });
  await service.save({ ...scenario, id, minPriority: 3 });
  await collector.receive({ ...message, chatId: channel.chatId });
  await assign({ paused: true, chatIds: [channel.chatId] });
  await collector.receive({ ...message, chatId: channel.chatId });
  await collector.receive({ ...message, details: { ...message.details, discussion: { channelId: channel.chatId } } });
  assert.deepEqual(saved, [['1'], ['1', '2', '3'], ['1', '2']]);
  const restored = createCaptureService(pool);
  await restored.refresh();
  assert.equal(restored.canRead(identity.accountName, identity.userId, channel.chatId), false);
  assert.equal(restored.canRead('other', identity.userId, channel.chatId), true);
  await assign({ chatIds: [chat.chatId], scenarioId: '' });
  await service.assign({ ...identity, chatIds, paused: true });
  assert.equal((await service.list()).scenarios[0].usageCount, 1);
  await service.assign({ ...identity, chatIds, paused: false });
  assert.equal((await list({ capture: 'scenario' })).memberships[0].chatId, channel.chatId);
  assert.equal((await list({ capture: 'default' })).memberships[0].chatId, chat.chatId);
  await memberships.replace(identity.accountName, identity.userId, [chat]);
  await publish();
  await service.refresh();
  assert.equal((await service.list()).scenarios[0].usageCount, 0);
  assert.equal((await list({ capture: 'scenario' })).memberships.length, 0);
  await service.remove({ id });
  assert.equal((await service.list()).scenarios.length, 0);
  await collector.receive(message);
  assert.deepEqual(saved.at(-1), ['1', '2', '3']);
});
