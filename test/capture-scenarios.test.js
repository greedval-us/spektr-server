import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createCapturePolicy } from '../src/modules/capture/domain/policy.js';
import { createCaptureService } from '../src/modules/capture/index.ts';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';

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

async function fixture(t) {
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
  const service = createCaptureService(pool);
  const memberships = createMembershipStore(pool, { onMembershipsChanged: service.refreshAccount });
  const publish = () => memberships.replace(identity.accountName, identity.userId, [channel, chat]);
  await publish();
  return { pool, service, memberships, publish };
}

const database = { skip: !process.env.TEST_DATABASE_URL };
const both = { ...identity, chatIds: [channel.chatId, chat.chatId] };

async function scenarioFixture(t) {
  const { pool, service } = await fixture(t);
  await createRuleCatalog(pool).saveCollection({ name: 'News' });
  const [{ id: collectionId }] = (await service.list()).collections;
  const scenario = await service.save({ name: 'Morning', collectionId, minPriority: 1 });
  const assignment = { ...both, scenarioId: scenario.id, expectedScenarioVersion: scenario.version };
  return { pool, service, scenario, assignment };
}

test('an assignment checks the displayed scenario version before changing any chat', database, async t => {
  const { service, scenario, assignment } = await scenarioFixture(t);
  const current = await service.save({ ...scenario, minPriority: 9 });
  await assert.rejects(service.assign({ ...assignment, paused: true }), { code: 'ABORTED' });
  await assert.rejects(service.assign({ ...assignment, expectedScenarioVersion: '' }), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(service.assign({ ...assignment, expectedScenarioVersion: '0' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.assign({ ...assignment, scenarioId: '' }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual((await service.get(both)).memberships, [channel, chat]);
  await service.assign({ ...assignment, expectedScenarioVersion: current.version });
  assert.deepEqual((await service.get(both)).memberships.map(row => row.scenarioVersion), ['2', '2']);
});

test('a concurrent edit invalidates the assigning instance even when its first assignment is uncommitted',
  { ...database, timeout: 15000 }, async t => {
    const { pool, service: editor, scenario, assignment } = await scenarioFixture(t);
    const connection = await pool.connect();
    const query = connection.query.bind(connection);
    let edit;
    // Hold the first assignment just before commit. Wait until PostgreSQL either blocks
    // the writer on this connection or lets the edit complete without seeing the assignment.
    t.mock.method(connection, 'query', async (sql, ...args) => {
      if (sql === 'COMMIT') {
        edit = editor.save({ ...scenario, minPriority: 9 });
        const blocked = async () => (await pool.query(
          'SELECT EXISTS (SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting',
          [connection.processID])).rows[0].waiting;
        while (!await Promise.race([edit, blocked()])) t.signal.throwIfAborted();
      }
      return query(sql, ...args);
    });
    const owner = createCaptureService({ connect: async () => connection, query: pool.query.bind(pool) });
    await owner.assign(assignment);
    await edit;
    await owner.refresh();
    const message = { account: identity.accountName, chatId: chat.chatId, details: { sessionUserId: identity.userId } };
    const accepts = priority => owner.match(message, (_, allows) => allows({ collectionId: scenario.collectionId, priority }));
    assert.equal(accepts(2), false);
    assert.equal(accepts(9), true);
  });

test('rejoining and changing the session identity discard a paused policy before the next sweep', database, async t => {
  const { memberships, service, publish } = await fixture(t);
  const readable = () => service.canRead(identity.accountName, identity.userId, channel.chatId);
  await service.assign({ ...both, paused: true });
  assert.equal(readable(), false);
  await memberships.replace(identity.accountName, identity.userId, [chat]);
  await publish();
  assert.equal(readable(), true);
  assert.equal(service.canRead(identity.accountName, identity.userId, chat.chatId), false);
  await memberships.identify(identity.accountName, '42');
  assert.equal(service.canRead(identity.accountName, identity.userId, chat.chatId), true);
});

test('two editors cannot overwrite or delete a newer scenario revision', database, async t => {
  const { service, pool } = await fixture(t);
  await createRuleCatalog(pool).saveCollection({ name: 'Work' });
  const [{ id: collectionId }] = (await service.list()).collections;
  const original = await service.save({ name: 'Daily', collectionId, minPriority: 1 });
  const other = createCaptureService(pool);
  const current = await service.save({ ...original, minPriority: 9 });
  await assert.rejects(other.save({ ...original, name: 'News' }), { code: 'ABORTED' });
  await assert.rejects(other.remove(original), { code: 'ABORTED' });
  await assert.rejects(other.save({ ...original, version: undefined }), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(other.remove({ id: original.id }), { code: 'FAILED_PRECONDITION' });
  assert.notEqual(original.version, current.version);
  assert.deepEqual((await other.list()).scenarios, [current]);
  const writes = await Promise.allSettled([service.save({ ...current, name: 'A' }), other.save({ ...current, name: 'B' })]);
  assert.equal(writes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(writes.find(result => result.status === 'rejected').reason.code, 'ABORTED');
});

test('selected chats are refreshed in order across pages, reject another user and omit departed peers', database, async t => {
  const { service, memberships } = await fixture(t);
  await service.assign({ ...both, paused: true });
  const selection = { ...both, chatIds: [...both.chatIds].reverse() };
  const page = await service.get(selection);
  assert.deepEqual(page.memberships, [{ ...chat, paused: true }, { ...channel, paused: true }]);
  await assert.rejects(service.get({ ...both, userId: '42' }), { code: 'ABORTED' });
  await assert.rejects(service.get({ ...both, chatIds: [chat.chatId, chat.chatId] }), { code: 'INVALID_ARGUMENT' });
  await memberships.replace(identity.accountName, identity.userId, [channel]);
  assert.deepEqual((await service.get(both)).memberships, [{ ...channel, paused: true }]);
  assert.deepEqual((await service.get({ ...both, chatIds: [chat.chatId] })).memberships, []);
});

test('bulk writes compare every previous setting under lock and do not rewrite unchanged rows', database, async t => {
  const { pool, service } = await fixture(t);
  const expected = both.chatIds.map(chatId => ({ chatId, paused: false, scenarioId: '' }));
  await service.assign({ ...both, chatIds: [channel.chatId], paused: true });
  const revision = async () => (await pool.query('SELECT capture_revision FROM telegram_membership_snapshots')).rows[0].capture_revision;
  const before = await revision();
  await assert.rejects(service.assign({ ...both, paused: true, expected }), { code: 'ABORTED' });
  assert.equal(service.canRead(identity.accountName, identity.userId, chat.chatId), true);
  await service.assign({ ...both, chatIds: [channel.chatId], paused: true });
  assert.equal(await revision(), before);
  expected[0].paused = true;
  await service.assign({ ...both, expected, paused: true });
  assert.notEqual(await revision(), before);
  assert.equal(service.canRead(identity.accountName, identity.userId, chat.chatId), false);
});

test('periodic reconciliation only loads settings for modified accounts', database, async t => {
  const { pool, service, memberships } = await fixture(t);
  await memberships.replace('second', '44', [channel]);
  await service.assign({ ...both, paused: true });
  await service.assign({ accountName: 'second', userId: '44', chatIds: [channel.chatId], paused: true });
  const peer = createCaptureService(pool);
  await peer.refresh();
  const loads = [];
  const query = pool.query.bind(pool);
  t.mock.method(pool, 'query', (sql, args) => {
    if (sql.includes('chat_capture_settings')) loads.push(args);
    return query(sql, args);
  });
  await peer.refresh();
  assert.equal(loads.length, 0);
  await service.assign({ ...both, paused: false });
  await peer.refresh();
  assert.deepEqual(loads, [[[identity.accountName]]]);
  assert.equal(peer.canRead(identity.accountName, identity.userId, chat.chatId), true);
  assert.equal(peer.canRead('second', '44', channel.chatId), false);
});

test('chat scenarios select exact rule reasons, pause individual peers and survive snapshot refresh', database, async t => {
  const { pool, service, memberships, publish } = await fixture(t);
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
  const catalog = createRuleCatalog(pool);
  await catalog.saveCollection({ name: 'Темы' });
  const [{ id: collectionId }] = (await service.list()).collections;
  const scenario = { name: 'Важные темы', collectionId, minPriority: 4 };
  const { id, version } = await service.save(scenario);
  const chatIds = [chat.chatId, channel.chatId];
  const assign = args => service.assign({ ...identity, chatIds, paused: false, scenarioId: id,
    expectedScenarioVersion: version, ...args });
  await assign();
  await publish();
  assert.equal((await service.list()).scenarios[0].usageCount, 2);
  assert.equal((await list({ capture: 'scenario' })).memberships[0].scenarioName, scenario.name);
  await assert.rejects(assign({ userId: '22' }), { code: 'ABORTED' });
  await assert.rejects(assign({ paused: true, chatIds: [chat.chatId, '-999'] }), { code: 'NOT_FOUND' });
  await assert.rejects(service.remove({ id, version }), { code: 'FAILED_PRECONDITION' });
  const [collection] = (await service.list()).collections;
  assert.ok(collection.version);
  await assert.rejects(catalog.deleteCollection(collection), { code: 'FAILED_PRECONDITION' });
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
  const updated = await service.save({ ...scenario, id, version, minPriority: 3 });
  assert.equal((await service.get(both)).memberships[0].scenarioVersion, updated.version);
  await collector.receive({ ...message, chatId: channel.chatId });
  await service.assign({ ...identity, paused: true, chatIds: [channel.chatId] });
  await collector.receive({ ...message, chatId: channel.chatId });
  await collector.receive({ ...message, details: { ...message.details, discussion: { channelId: channel.chatId } } });
  assert.deepEqual(saved, [['1'], ['1', '2', '3'], ['1', '2']]);
  const restored = createCaptureService(pool);
  await restored.refresh();
  assert.equal(restored.canRead(identity.accountName, identity.userId, channel.chatId), false);
  assert.equal(restored.canRead('other', identity.userId, channel.chatId), true);
  await service.assign({ ...identity, chatIds: [chat.chatId], scenarioId: '' });
  await service.assign({ ...identity, chatIds, paused: true });
  assert.equal((await service.list()).scenarios[0].usageCount, 1);
  await service.assign({ ...identity, chatIds, paused: false });
  assert.equal((await list({ capture: 'scenario' })).memberships[0].chatId, channel.chatId);
  assert.equal((await list({ capture: 'default' })).memberships[0].chatId, chat.chatId);
  await memberships.replace(identity.accountName, identity.userId, [chat]);
  await publish();
  assert.equal((await service.list()).scenarios[0].usageCount, 0);
  assert.equal((await list({ capture: 'scenario' })).memberships.length, 0);
  await service.remove(updated);
  assert.equal((await service.list()).scenarios.length, 0);
  await collector.receive(message);
  assert.deepEqual(saved.at(-1), ['1', '2', '3']);
});
