import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { createServices } from '../src/runtime/services.js';

function transactionalPool(query) {
  return {
    query,
    async connect() {
      return {
        on() {}, off() {}, release() {},
        async query(sql, params) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return {};
          if (sql.endsWith('FOR UPDATE')) return { rows: [] };
          return query(sql, params);
        },
      };
    },
  };
}

const phrase = { kind: 'phrase', value: 'связь', priority: 1 };
const key = { id: '2', version: '7' };

test('single creates publish only committed insertions and do not activate duplicates', async t => {
  const events = [];
  const change = t.mock.fn(async () => events.push('activated'));
  const addition = { ...phrase, ruleId: '7', collectionId: '4', collectionName: 'News', comment: 'note' };
  let duplicate = false;
  const catalog = createRuleCatalog({
    async connect() {
      return {
        on() {}, off() {}, release() {},
        async query(sql) {
          if (sql.endsWith('FOR UPDATE')) return { rows: [{ revision: '5' }] };
          if (sql.includes('SELECT revision')) return { rows: [{ revision: duplicate ? '5' : '6' }] };
          if (sql.includes('INSERT')) return { rows: [duplicate ? { added: 0 } : { added: 1, additions: [addition] }] };
          events.push(sql);
          return {};
        },
      };
    },
  }, change);
  const input = { ...phrase, collectionId: '4', comment: 'note' };
  assert.deepEqual(await catalog.saveRule(input), {});
  assert.deepEqual(events, ['BEGIN', 'COMMIT', 'activated']);
  assert.deepEqual(change.mock.calls[0].arguments, [{ baseRevision: '5', revision: '6', additions: [addition] }]);
  duplicate = true;
  await assert.rejects(catalog.saveRule(input), { code: 'ALREADY_EXISTS' });
  assert.equal(change.mock.callCount(), 1);
});

test('production catalog waits for activation after each mutation, including a partially accepted batch', async () => {
  const gate = Promise.withResolvers();
  let revision = 0;
  let loads = 0;
  const pool = transactionalPool(async sql => {
    if (sql.includes('SELECT revision')) return { rows: [{ revision: String(revision) }] };
    if (sql.includes('SELECT rules.kind')) {
      if (++loads === 1) await gate.promise;
      return { rows: [phrase] };
    }
    if (sql.includes('WITH filtered')) return { rows: [{ total: '1' }] };
    revision++;
    if (sql.includes('jsonb_to_recordset')) return { rows: [{ added: 1 }] };
    return { rowCount: 1 };
  });
  const { handlers: { ruleCatalog: catalog } } = createServices(pool, {});
  let complete = false;
  const first = catalog.saveRule(phrase).then(() => { complete = true; });
  await flush();
  assert.equal(loads, 1);
  assert.equal(complete, false);
  gate.resolve();
  await first;
  await catalog.saveRule({ ...phrase, ...key });
  await catalog.saveCollection({ name: 'Темы' });
  await catalog.saveCollection({ ...key, name: 'Новости' });
  await catalog.deleteCollection(key);
  await catalog.deleteRule({ ...key, kind: 'phrase' });
  assert.equal(loads, 6);
  assert.deepEqual(await catalog.importRules({ rules: [phrase, { ...phrase, value: '' }] }),
    { added: 1, duplicates: 0, failedRow: 2, errorCode: 'INVALID_ARGUMENT' });
  assert.equal(loads, 7);
  await catalog.listRules();
  await assert.rejects(catalog.saveRule({}), { code: 'INVALID_ARGUMENT' });
  assert.equal(loads, 7);
});

test('commits behind an older poll share one later read, and in-flight delivery uses the new rules', async () => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let loads = 0;
  let revision = 1;
  const saved = [];
  const collector = createMessageCollector({
    readRevision: async () => revision,
    async loadRules() {
      if (++loads === 1) {
        started.resolve();
        await gate.promise;
        return [];
      }
      return [{ ...phrase, priority: revision }];
    },
    saveMessage: async (_, matches) => saved.push(matches[0].priority),
  });
  const poll = collector.refreshRules();
  await started.promise;
  revision++;
  const first = collector.rulesChanged();
  revision++;
  const second = collector.rulesChanged();
  assert.equal(collector.hasRules(), true);
  const incoming = collector.receive({ text: phrase.value });
  gate.resolve();
  await Promise.all([poll, first, second, incoming]);
  await collector.refreshRules();
  assert.equal(loads, 2);
  assert.deepEqual(saved, [3]);
});

test('a failed post-commit refresh preserves the write result and the next poll retries the same revision', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let loads = 0;
  const collector = createMessageCollector({
    readRevision: async () => '7',
    loadRules: async () => ++loads === 1 ? [{}] : [phrase],
  });
  const catalog = createRuleCatalog({ query: async () => ({ rowCount: 1 }) }, collector.rulesChanged);
  assert.deepEqual(await catalog.saveRule(phrase), {});
  assert.equal(warn.mock.callCount(), 1);
  await collector.refreshRules();
  assert.equal(loads, 2);
  assert.equal(collector.hasRules(), true);
});

test('failed activation blocks stale deliveries until a successful retry', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const gate = Promise.withResolvers();
  const saved = [];
  let loads = 0;
  const collector = createMessageCollector({
    loadRules: async () => ++loads === 1 ? [phrase] : loads === 2 ? gate.promise : [{ ...phrase, priority: 7 }],
    saveMessage: async (message, matches) => saved.push([message.id, matches[0].priority]),
  });
  await collector.refreshRules();
  const first = collector.rulesChanged();
  const second = collector.rulesChanged();
  const waiting = collector.receive({ text: phrase.value, id: 1 });
  await flush();
  assert.deepEqual(saved, []);
  gate.reject(new Error('snapshot unavailable'));
  await Promise.all([first, second, waiting]);
  await collector.receive({ text: phrase.value, id: 2 });
  assert.deepEqual(saved, [[1, 7], [2, 7]]);
  assert.equal(warn.mock.callCount(), 1);
});

test('a failed activation cannot release a delivery before the next committed update settles', async t => {
  t.mock.method(console, 'warn', () => {});
  const firstLoad = Promise.withResolvers();
  const secondLoad = Promise.withResolvers();
  const saved = [];
  let loads = 0;
  const collector = createMessageCollector({
    loadRules: async () => ++loads === 1 ? firstLoad.promise : secondLoad.promise,
    saveMessage: async (_, matches) => saved.push(matches[0].priority),
  });
  const first = collector.rulesChanged();
  await flush();
  const waiting = collector.receive({ text: phrase.value });
  const second = collector.rulesChanged();
  firstLoad.reject(new Error('first load failed'));
  await first;
  assert.deepEqual(saved, []);
  secondLoad.resolve([{ ...phrase, priority: 7 }]);
  await Promise.all([second, waiting]);
  assert.deepEqual(saved, [7]);
});

test('a delivery waiting for one activation follows a second committed update too', async () => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const saved = [];
  let loads = 0;
  const collector = createMessageCollector({
    async loadRules() {
      if (++loads === 1) {
        started.resolve();
        await gate.promise;
      }
      return [{ ...phrase, priority: loads }];
    },
    saveMessage: async (_, matches) => saved.push(matches[0].priority),
  });
  const first = collector.rulesChanged();
  await started.promise;
  const delivery = collector.receive({ text: phrase.value });
  const second = collector.rulesChanged();
  gate.resolve();
  await Promise.all([delivery, first, second]);
  assert.deepEqual(saved, [2]);
});

test('an earlier database error takes precedence over an invalid input row during fallback', async t => {
  const changed = t.mock.fn();
  const attempted = [];
  const catalog = createRuleCatalog(transactionalPool(async (sql, params) => {
    if (sql.includes('jsonb_to_recordset')) {
      assert.deepEqual(JSON.parse(params[0]).map(item => item.ordinal), [0, 1, 2, 3]);
      throw Object.assign(new Error(), { code: '23503' });
    }
    attempted.push(params[0]);
    if (params[0] === 'duplicate') throw Object.assign(new Error(), { code: '23505' });
    if (params[0] === 'missing') throw Object.assign(new Error(), { code: '23503' });
    return { rowCount: 1 };
  }), changed);
  const rules = ['first', 'duplicate', 'missing', 'untouched', ''].map(value => ({ ...phrase, value }));
  assert.deepEqual(await catalog.importRules({ rules }), {
    added: 1, duplicates: 1, failedRow: 3, errorCode: 'NOT_FOUND',
  });
  assert.deepEqual(attempted, ['first', 'duplicate', 'missing']);
  assert.equal(changed.mock.callCount(), 1);
});

test('import refreshes only once for a committed fallback prefix even if a later write fails', async t => {
  const changed = t.mock.fn();
  let fallback = false;
  const catalog = createRuleCatalog(transactionalPool(async (sql, params) => {
    if (sql.includes('jsonb_to_recordset')) {
      if (!fallback) return { rows: [{ added: 0 }] };
      throw Object.assign(new Error(), { code: '40P01' });
    }
    if (params[0] === 'last') throw new Error('connection lost');
    return { rowCount: 1 };
  }), changed);
  await catalog.importRules({ rules: [phrase] });
  assert.equal(changed.mock.callCount(), 0);
  fallback = true;
  const rules = ['first', 'second', 'last'].map(value => ({ ...phrase, value }));
  await assert.rejects(catalog.importRules({ rules }), /connection lost/);
  assert.equal(changed.mock.callCount(), 1);
});
