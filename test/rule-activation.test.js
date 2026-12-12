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
