import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createPool, saveMatches } from '../src/db/index.js';
import { createRuleCatalog } from '../src/db/rule-catalog.js';
import { loadStoredRules } from '../src/db/rules.js';
import { compileRules } from '../src/rules/index.js';

test('rejects invalid rule IDs, text, priorities and page limits before querying PostgreSQL', async () => {
  const catalog = createRuleCatalog({});
  const phrase = { kind: 'phrase', value: 'слово', priority: 0 };
  const invalid = { code: 'INVALID_ARGUMENT' };
  for (const value of ['0', '01', '-1', '123\n', '9223372036854775808', 42]) {
    await assert.rejects(catalog.saveRule({ ...phrase, kind: 'sender', value }), invalid);
    await assert.rejects(catalog.deleteRule({ kind: 'phrase', id: value }), invalid);
  }
  for (const patch of [{ kind: 'unknown' }, { value: ' \t ' }, { comment: 'bad\0text' }, { value: '\uD800' },
    { priority: -1 }, { priority: 2147483648 }, { priority: '2' }, { collectionId: '-2' }]) {
    await assert.rejects(catalog.saveRule({ ...phrase, ...patch }), invalid);
  }
  await assert.rejects(catalog.listRules({ offset: -1 }), invalid);
  await assert.rejects(catalog.listRules({ limit: 101 }), invalid);
  await assert.rejects(catalog.saveCollection({ name: '\n' }), invalid);
  await assert.rejects(catalog.deleteCollection({ id: '' }), invalid);
});

test('an omitted proto3 priority is stored as zero', async () => {
  let parameters;
  const catalog = createRuleCatalog({ async query(sql, values) {
    parameters = values;
    return { rowCount: 1 };
  } });
  await catalog.saveRule({ kind: 'sender', value: '42' });
  assert.deepEqual(parameters, ['42', 0, '', null]);
});

test('upgrades legacy rules and manages both rule types, collections and empty catalog state', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the PostgreSQL catalog test',
}, async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const admin = createPool(url.toString());
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());
  const migration = filename => readFile(new URL('../migrations/' + filename, import.meta.url), 'utf8');
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await migration('001_capture.sql'));
    await pool.query(await migration('002_monitoring.sql'));
    await pool.query(await migration('003_message_details.sql'));
    await pool.query("INSERT INTO monitored_phrases (phrase, phrase_key, enabled) VALUES ('Сеть', 'сеть', false)");
    await pool.query(await migration('018_rule_catalog.sql'));
    await pool.query(`
      WITH legacy AS (
        INSERT INTO captured_messages (account, chat_id, message_id, body, sent_at, priority)
        VALUES ('reader', -1, 1, 'Сеть', now(), 3) RETURNING id
      )
      INSERT INTO message_matches (captured_message_id, kind, value, priority)
      SELECT id, 'phrase', 'Сеть', 3 FROM legacy
    `);
    await pool.query(await migration('019_match_snapshots.sql'));
    const snapshots = async messageId => (await pool.query(`
      SELECT m.kind, m.value, m.priority, m.rule_id AS "ruleId", m.comment,
             m.collection_id AS "collectionId", m.collection_name AS "collectionName", m.matched_text AS "matchedText"
      FROM message_matches m JOIN captured_messages c ON m.captured_message_id = c.id
      WHERE c.message_id = $1 ORDER BY m.kind
    `, [messageId])).rows;
    assert.deepEqual(await snapshots(1), [{
      kind: 'phrase', value: 'Сеть', priority: 3, ruleId: null, comment: null,
      collectionId: null, collectionName: null, matchedText: null,
    }]);
    const catalog = createRuleCatalog(pool);
    const legacy = { id: '1', kind: 'phrase', value: 'Сеть', priority: 0, comment: '', collectionId: '', enabled: false };
    assert.deepEqual(await catalog.listRules(), { rules: [legacy], collections: [], total: 1 });
    assert.deepEqual(await loadStoredRules(pool), []);
    await catalog.saveRule({ ...legacy, value: 'Узел', comment: 'старое правило' });
    assert.equal((await catalog.listRules()).rules[0].enabled, false);
    await catalog.deleteRule(legacy);
    assert.deepEqual(await loadStoredRules(pool), []);

    await catalog.saveCollection({ name: '  Новости ' });
    await assert.rejects(catalog.saveCollection({ name: 'НОВОСТИ' }), { code: 'ALREADY_EXISTS' });
    const [{ id: collectionId }] = (await catalog.listRules()).collections;
    await catalog.saveCollection({ id: collectionId, name: 'Сигналы' });

    const phrase = { kind: 'phrase', value: ' Café ', priority: 8, comment: 'Текст\nпояснения', collectionId };
    const sender = { kind: 'sender', value: '9007199254740993', priority: 11, comment: 'Автор' };
    const creations = await Promise.allSettled([catalog.saveRule(phrase), catalog.saveRule(phrase)]);
    assert.deepEqual(creations.map(result => result.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(creations.find(result => result.status === 'rejected').reason.code, 'ALREADY_EXISTS');
    await assert.rejects(catalog.saveRule({ ...phrase, value: 'CAFE\u0301' }), { code: 'ALREADY_EXISTS' });
    await catalog.saveRule(sender);
    await assert.rejects(catalog.saveRule(sender), { code: 'ALREADY_EXISTS' });

    const page = await catalog.listRules({ limit: 1 });
    const storedSender = { ...sender, id: sender.value, collectionId: '', enabled: true };
    assert.deepEqual(page, { total: 2, rules: [storedSender], collections: [{ id: collectionId, name: 'Сигналы' }] });
    const filtered = await catalog.listRules({ collectionId });
    const [{ id: phraseId }] = filtered.rules;
    assert.equal(filtered.total, 1);
    assert.deepEqual(filtered.rules, [{ ...phrase, id: phraseId, value: 'Café', enabled: true }]);
    assert.deepEqual((await catalog.listRules({ limit: 1, offset: 1 })).rules, filtered.rules);
    assert.deepEqual(await catalog.listRules({ offset: 5 }), { ...page, rules: [] });

    const editedSender = { ...sender, id: sender.value, value: '9223372036854775807', priority: 5, collectionId };
    await catalog.saveRule(editedSender);
    const rules = await loadStoredRules(pool);
    assert.deepEqual(rules, [
      { ...phrase, ruleId: phraseId, value: 'Café', collectionName: 'Сигналы' },
      { ...sender, ruleId: editedSender.value, value: editedSender.value, priority: 5, collectionId, collectionName: 'Сигналы' },
    ]);
    const message = {
      account: 'reader', chatId: '-1', messageId: '2', senderId: editedSender.value,
      sentAt: new Date('2026-01-01T00:00:00Z'), text: 'CAFE\u0301 сегодня',
    };
    const capture = async loaded => saveMatches(pool, message, compileRules(loaded, { combineDuplicates: true })(message));
    await capture(rules);
    const original = [{ ...rules[0], matchedText: 'CAFE\u0301' }, { ...rules[1], matchedText: message.senderId }];
    assert.deepEqual(await snapshots(2), original);
    await catalog.saveCollection({ id: collectionId, name: 'Переименовано' });
    await catalog.saveRule({ ...phrase, id: phraseId, value: 'café', priority: 99, comment: 'Новая версия' });
    await capture(await loadStoredRules(pool));
    assert.deepEqual(await snapshots(2), original);
    assert.equal((await pool.query('SELECT priority FROM captured_messages WHERE message_id = 2')).rows[0].priority, 8);
    await assert.rejects(catalog.deleteRule(storedSender), { code: 'NOT_FOUND' });
    await catalog.deleteCollection({ id: collectionId });
    assert.deepEqual((await catalog.listRules()).rules.map(rule => rule.collectionId), ['', '']);
    await assert.rejects(catalog.saveRule({ ...phrase, id: phraseId }), { code: 'NOT_FOUND' });
    await catalog.deleteRule({ kind: 'phrase', id: phraseId });
    await catalog.deleteRule({ kind: 'sender', id: editedSender.value });
    assert.deepEqual(await snapshots(2), original);
    assert.deepEqual(await catalog.listRules(), { rules: [], collections: [], total: 0 });
    assert.deepEqual(await loadStoredRules(pool), []);

    const imported = { ...phrase, collectionId: '' };
    const missingCollection = { ...phrase, value: 'Недоступная коллекция' };
    const { added, duplicates, failedRow, errorCode } = await catalog.importRules({
      rules: [imported, { ...imported, value: 'CAFE\u0301' }, sender, missingCollection, { ...sender, value: '42' }],
    });
    assert.deepEqual({ added, duplicates, failedRow, errorCode }, { added: 2, duplicates: 1, failedRow: 4, errorCode: 'NOT_FOUND' });
    assert.deepEqual((await catalog.listRules()).rules.map(({ value }) => value), [sender.value, 'Café']);
    assert.deepEqual(await catalog.importRules({ rules: [imported, sender] }),
      { added: 0, duplicates: 2, failedRow: 0, errorCode: '' });
  } finally {
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
