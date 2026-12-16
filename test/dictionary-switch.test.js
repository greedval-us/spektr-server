import assert from 'node:assert/strict';
import test from 'node:test';
import { Dictionaries } from '../src/modules/dictionary/dictionaries.ts';
import { PersonalDictionary } from '../src/contracts/vocabulary.ts';
import { createPhraseIndex } from '../src/modules/rules/domain/phrase-index.ts';

const source = (revision, lemmas = word => [word]) => ({
  current: { revision, lemmas }, hash: String(revision), archive: Buffer.from(String(revision)),
});
const extra = { hash: 'wiki', current: { date: '2026-01-01', lemmas: () => [] }, archive: Buffer.from('wiki') };
const rules = () => Array.from({ length: 4096 }, (_, i) => ({ key: 'покупка дома ' + i }));
const updated = word => [{ покупка: 'купить', дома: 'дом' }[word] ?? word];

test('base replacements publish all indexes and archives together without scanning on first match', async () => {
  const primary = source(1);
  const dictionaries = new Dictionaries(primary, extra);
  const old = dictionaries.versions();
  const search = createPhraseIndex(rules(), dictionaries);
  const message = 'купить дом 120';
  assert.equal(search(message).size, 0);
  let calls = 0;
  Object.assign(primary, source(2, word => { calls++; return updated(word); }));
  const ready = dictionaries.activate();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls > 0);
  assert.deepEqual(dictionaries.versions(), old);
  assert.equal(dictionaries.archive(old.primaryHash).toString(), '1');
  assert.equal(search(message).size, 0);
  const appended = createPhraseIndex([{ key: 'покупка дома' }], dictionaries);
  await ready;
  assert.equal(dictionaries.versions().primaryRevision, 2);
  assert.equal(dictionaries.archive(old.primaryHash), undefined);
  calls = 0;
  assert.equal(search(message).size, 1);
  assert.equal(appended(message).size, 1);
  assert.ok(calls <= 3, 'first message must not trigger analysis of catalog words');
});

test('a manual edit and a newer source during preparation cannot be overwritten by stale results', async () => {
  const primary = source(1);
  const dictionaries = new Dictionaries(primary, extra);
  const search = createPhraseIndex(rules(), dictionaries);
  Object.assign(primary, source(2));
  const first = dictionaries.activate();
  await new Promise(resolve => setImmediate(resolve));
  dictionaries.setPersonal(new PersonalDictionary([{ lemma: 'покупка', forms: ['сделка'] }]));
  Object.assign(primary, source(3, updated));
  await Promise.all([first, dictionaries.activate()]);
  assert.equal(dictionaries.versions().primaryRevision, 3);
  assert.equal(search('сделка дом 35').size, 1);
  assert.equal(search('купить дом 35').size, 0);
});

test('failed preparation keeps previously staged segments live and permits retry', async () => {
  const primary = source(1);
  const dictionaries = new Dictionaries(primary, extra);
  const search = createPhraseIndex([{ key: 'покупка дома' }], dictionaries);
  const second = createPhraseIndex([{ key: 'ошибка' }], dictionaries);
  Object.assign(primary, source(2, word => {
    if (word === 'ошибка') throw new Error('bad dictionary');
    return updated(word);
  }));
  await assert.rejects(dictionaries.activate(), /bad dictionary/);
  assert.equal(dictionaries.versions().primaryRevision, 1);
  assert.equal(search('купить дом').size, 0);
  assert.equal(second('ошибка').size, 1);
  Object.assign(primary, source(3, updated));
  await dictionaries.activate();
  assert.equal(search('купить дом').size, 1);
});
