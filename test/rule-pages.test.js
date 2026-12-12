import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { createCaptureService } from '../src/modules/capture/index.ts';
import { telegramPages } from '../src/config/telegram.js';

test('malformed or mismatched rule cursors never reach storage', async () => {
  const catalog = createRuleCatalog({ query: () => assert.fail('unexpected query') });
  for (const cursor of [[], 1, 'garbage', 'a'.repeat(1000), '1:phrase:1:1:42']) {
    await assert.rejects(catalog.listRules({ cursor }), { code: 'INVALID_ARGUMENT' });
  }
});

test('keyset pagination covers tied priorities, stale cursors and bounded directories', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = 'catalog_pages_' + randomUUID().replaceAll('-', '');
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
  const catalog = createRuleCatalog(pool);
  for (const [kind, value, priority] of [
    ['phrase', 'a', 10], ['sender', '1', 10], ['phrase', 'b', 10],
    ['sender', '9007199254740993', 10], ['phrase', 'c', 0], ['sender', '2', 0],
  ]) await catalog.saveRule({ kind, value, priority, comment: 'memo' });
  const expected = (await catalog.listRules()).rules;
  const actual = [];
  const first = await catalog.listRules({ limit: 1, cursor: '' });
  assert.ok(first.nextCursor);
  for (let page = first; page && actual.length < 7;) {
    actual.push(...page.rules);
    page = page.nextCursor ? await catalog.listRules({ limit: 1, cursor: page.nextCursor }) : null;
  }
  assert.deepEqual(actual, expected);
  await assert.rejects(catalog.listRules({ collectionId: '99', cursor: first.nextCursor }), { code: 'INVALID_ARGUMENT' });
  const unchanged = () => catalog.listRules({ limit: 1, cursor: first.nextCursor });
  const next = await unchanged();
  const duplicate = await catalog.importRules({ rules: [
    { kind: 'phrase', value: ' A ' }, { kind: 'sender', value: '1' },
  ] });
  assert.equal(duplicate.duplicates, 2);
  assert.deepEqual(await unchanged(), next);
  for (const entry of [actual[0], actual.find(row => row.kind === 'sender')]) {
    const stale = { ...entry, version: String(BigInt(entry.version) + 1n) };
    await assert.rejects(catalog.saveRule(stale), { code: 'ABORTED' });
    await assert.rejects(catalog.deleteRule(stale), { code: 'ABORTED' });
    assert.deepEqual(await unchanged(), next);
  }
  await catalog.saveRule({ ...actual[0], priority: 20 });
  assert.equal((await catalog.listRules()).rules[0].comment, 'memo');
  await assert.rejects(catalog.saveRule({ ...actual[0], priority: 1 }), { code: 'ABORTED' });
  await assert.rejects(catalog.listRules({ cursor: first.nextCursor }), { code: 'ABORTED' });
  await pool.query(`INSERT INTO rule_collections(name,name_key) SELECT i::text, i::text FROM generate_series(1,$1::int) AS i`,
    [telegramPages.maxSize + 1]);
  await pool.query(`INSERT INTO capture_scenarios(name,name_key,collection_id,min_priority)
    SELECT name,name_key,id,0 FROM rule_collections`);
  const capture = createCaptureService(pool);
  const frames = [];
  await catalog.streamRules({ cursor: '', knownCollectionsVersion: '', limit: 1 }, frame => frames.push(frame));
  assert.ok(frames[0].nextCursor);
  assert.ok(frames[0].collectionsVersion);
  assert.equal(frames.flatMap(f => f.collections ?? []).length, telegramPages.maxSize + 1);
  assert.ok(frames.every(f => (f.collections?.length ?? 0) <= telegramPages.maxSize));
  const cached = await catalog.listRules({ cursor: '', knownCollectionsVersion: frames[0].collectionsVersion });
  assert.deepEqual(cached.collections, []);
  const catalogs = [];
  await capture.stream(frame => catalogs.push(frame));
  assert.equal(catalogs.flatMap(f => f.collections ?? []).length, telegramPages.maxSize + 1);
  assert.equal(catalogs.flatMap(f => f.scenarios ?? []).length, telegramPages.maxSize + 1);
  assert.ok(catalogs.every(f => (f.scenarios?.length ?? 0) <= telegramPages.maxSize));

  const [collection] = frames.flatMap(f => f.collections ?? []);
  const query = { cursor: frames[0].nextCursor, knownCollectionsVersion: frames[0].collectionsVersion };
  const stale = { ...collection, version: String(BigInt(collection.version) + 1n) };
  await assert.rejects(catalog.saveCollection(stale), { code: 'ABORTED' });
  await assert.rejects(catalog.deleteCollection(stale), { code: 'ABORTED' });
  assert.deepEqual((await catalog.listRules(query)).collections, []);
  await catalog.saveCollection({ ...collection, name: 'Renamed' });
  await assert.rejects(catalog.listRules(query), { code: 'ABORTED' });
  const afterRename = await catalog.listRules({ limit: 1, knownCollectionsVersion: query.knownCollectionsVersion });
  assert.notEqual(afterRename.collectionsVersion, query.knownCollectionsVersion);
  const beforeTruncate = await catalog.listRules({ cursor: '', limit: 1, knownCollectionsVersion: afterRename.collectionsVersion });
  await pool.query('TRUNCATE monitored_telegram_users');
  await assert.rejects(catalog.listRules({ cursor: beforeTruncate.nextCursor, knownCollectionsVersion: afterRename.collectionsVersion }),
    { code: 'ABORTED' });
});
