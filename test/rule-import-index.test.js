import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { createPool, migrate } from '../src/db/index.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { loadStoredRules, readRuleRevision } from '../src/modules/rules/infrastructure/postgres/rules.js';
import { compileRules, createCatalogIndex } from '../src/modules/rules/domain/index.js';

const phrase = (ruleId, value) => ({ kind: 'phrase', ruleId, value, priority: 1, collectionId: '7' });

test('merged phrase indexes match a single compilation, preserving order, Unicode and collection filters', () => {
  const sender = { kind: 'sender', ruleId: '42', value: '42', priority: 3, collectionId: '7' };
  const base = phrase('1', 'he');
  const first = phrase('9007199254740992', 'she');
  const second = phrase('9007199254740993', 'hers');
  const stem = { ...phrase('9007199254740994', 'искра'), collectionId: '8' };
  const last = phrase('9007199254740995', 'café');
  const index = createCatalogIndex([base, sender]);
  index.append([second, first]);
  index.append([stem]);
  index.append([last]);
  const complete = compileRules([base, first, second, stem, last, sender], { combineDuplicates: true });
  assert.throws(() => index.append([phrase('11', 'bad'), {}]), TypeError);
  assert.equal(index.ruleCount, complete.ruleCount);
  const message = { caption: 'İ uSHErs ИСКРАМИ Cafe\u0301 bad', senderId: '42' };
  for (const collection of [undefined, '7', '8']) {
    assert.deepEqual(index.match(message, undefined, collection), complete(message, undefined, collection));
  }
});

test('a poll which already saw the committed batch cannot append it twice', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const saved = [];
  let revision = '20';
  const additions = [phrase('1', 'match')];
  const collector = createMessageCollector({
    readRevision: async () => revision,
    async loadRules() {
      started.resolve();
      await finish.promise;
      return additions;
    },
    saveMessage: async (_, matches) => saved.push(...matches),
  });
  const poll = collector.refreshRules();
  await started.promise;
  revision = '22';
  const write = collector.rulesChanged({ baseRevision: '20', revision, additions });
  const delivery = collector.receive({ text: 'match' });
  finish.resolve();
  await Promise.all([poll, write, delivery]);
  assert.equal(saved.length, 1);
});

async function catalogPool(t) {
  const schema = 'rule_import_' + randomUUID().replaceAll('-', '');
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
  return pool;
}

test('50 imports activate each batch with one catalog load and reload after an external write', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await catalogPool(t);
  const loaded = [];
  const saved = [];
  const collector = createMessageCollector({
    readRevision: () => readRuleRevision(pool),
    async loadRules() {
      const rows = await loadStoredRules(pool);
      loaded.push(rows?.length ?? null);
      return rows;
    },
    fallbackMatchRules: compileRules([{ kind: 'phrase', value: 'fallback', priority: 0 }]),
    saveMessage: async (_, matches) => saved.push(matches),
  });
  const catalog = createRuleCatalog(pool, collector.rulesChanged);
  await collector.refreshRules();
  await catalog.saveCollection({ name: 'News' });
  const [{ id: collectionId }] = (await catalog.listRules()).collections;
  for (let batch = 0; batch < 50; batch++) {
    const rules = Array.from({ length: 100 }, (_, i) => ({
      kind: 'phrase', value: 'word_' + String(batch * 100 + i).padStart(4, '0'), collectionId,
    }));
    assert.equal((await catalog.importRules({ rules })).added, 100);
    await collector.receive({ text: 'fallback ' + rules[99].value });
    assert.deepEqual(saved.pop().map(m => [m.value, m.collectionName]), [[rules[99].value, 'News']]);
  }
  const beforeDuplicates = await readRuleRevision(pool);
  assert.equal((await catalog.importRules({ rules: [{ kind: 'phrase', value: 'word_0000' }] })).added, 0);
  assert.equal(await readRuleRevision(pool), beforeDuplicates);
  await collector.refreshRules();
  assert.deepEqual(loaded, [null, 100]);
  const sender = { kind: 'sender', value: '9007199254740993', comment: 'author' };
  assert.deepEqual(await catalog.importRules({ rules: [sender, sender, {}] }),
    { added: 1, duplicates: 1, failedRow: 3, errorCode: 'INVALID_ARGUMENT' });
  const message = { text: 'word_4999 word_0000', senderId: sender.value };
  await collector.receive(message);
  assert.deepEqual(saved.pop(), compileRules(await loadStoredRules(pool), { combineDuplicates: true })(message));
  assert.deepEqual(loaded, [null, 100]);

  await pool.query("UPDATE monitored_phrases SET enabled = false WHERE phrase = 'word_0000'");
  await catalog.importRules({ rules: [{ kind: 'phrase', value: 'latest' }] });
  await collector.receive({ text: 'word_0000 latest' });
  assert.deepEqual(saved.pop().map(m => m.value), ['latest']);
  assert.deepEqual(loaded, [null, 100, 5001]);
});

test('single creates append committed snapshots, edits and competing revisions replace the index', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await catalogPool(t);
  const saved = [];
  const load = t.mock.fn(() => loadStoredRules(pool));
  const collector = createMessageCollector({
    readRevision: () => readRuleRevision(pool), loadRules: load,
    fallbackMatchRules: compileRules([{ kind: 'phrase', value: 'fallback', priority: 0 }]),
    saveMessage: async (_, matches) => saved.push(matches),
  });
  const catalog = createRuleCatalog(pool, collector.rulesChanged);
  await collector.refreshRules();
  await catalog.saveCollection({ name: 'News' });
  const [collection] = (await catalog.listRules()).collections;
  const sender = { kind: 'sender', value: '9007199254740993', comment: 'sender' };
  const word = { kind: 'phrase', value: ' Cafe\u0301 ', collectionId: collection.id, priority: 10, comment: 'note' };
  const message = { text: 'fallback CAFÉ today', senderId: sender.value };
  async function check(loads) {
    await collector.receive(message);
    const expected = compileRules(await loadStoredRules(pool), { combineDuplicates: true })(message);
    assert.deepEqual(saved.splice(0), expected.length ? [expected] : []);
    assert.equal(load.mock.callCount(), loads);
  }
  await catalog.saveRule(sender);
  await check(2); // An initialized DB catalog replaces the file fallback.
  await catalog.saveRule(word);
  await check(2);
  await assert.rejects(catalog.saveRule({ ...word, value: 'CAFÉ' }), { code: 'ALREADY_EXISTS' });
  await assert.rejects(catalog.saveRule(sender), { code: 'ALREADY_EXISTS' });
  await assert.rejects(catalog.saveRule({ ...word, value: 'today', collectionId: '999' }), { code: 'NOT_FOUND' });
  await check(2);
  const [first] = (await catalog.listRules()).rules;
  await catalog.saveRule({ ...first, value: 'edited' });
  await check(3);
  await catalog.saveRule({ ...word, value: 'today' });
  await check(3);
  await catalog.saveCollection({ ...collection, name: 'Local' });
  await check(4);
  await pool.query('UPDATE monitored_telegram_users SET enabled = false');
  await catalog.saveRule({ ...word, value: 'CAFÉ' });
  await check(5);
  await catalog.deleteRule((await catalog.listRules()).rules[0]);
  await check(6);
});
