import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { gzipSync, gunzipSync } from 'node:zlib';
import { dictionaries, primary, wiki } from '../src/config/dictionary.ts';
import { compileRules } from '../src/modules/rules/domain/index.js';
import { PersonalDictionary, Wiktionary } from '../src/contracts/vocabulary.ts';
import { WikiBuilder } from '../src/modules/dictionary/wiki-builder.ts';
import { WikiUpdates } from '../src/modules/dictionary/wiki-updates.ts';

test('both shipped dictionaries recognize phrases, ambiguous readings and inflections with stress marks', () => {
  assert.equal(primary.current.revision, 417260);
  assert.equal(wiki.current.date, '2026-12-13');
  for (const [lemma, form] of [['ребёнок', 'детей'], ['маркетплейс', 'маркетплейсах'],
    ['нейросеть', 'нейросетями'], ['кринж', 'кринжа'], ['криптовалюта', 'криптовалютами'],
    ['самозанятый', 'самозанятыми'], ['самозанятой', 'самозанятыми']]) {
    assert.ok(dictionaries.current.lemmas(form).includes(lemma), form);
  }
  const match = compileRules([{ kind: 'phrase', value: 'новая нейросеть', priority: 2 }]);
  assert.equal(match({ caption: 'О НОВЫХ нейросетях и новой нейросети' })[0].matchedText, 'НОВЫХ нейросетях');
  assert.deepEqual(match({ text: 'новыми другими нейросетями' }), []);
});

test('custom dictionary has priority, rejects ambiguous entries and is reversible without rebuilding rules', t => {
  t.after(() => dictionaries.setPersonal(new PersonalDictionary([])));
  const match = compileRules([{ kind: 'phrase', value: 'новый чатбот', priority: 1 }]);
  const message = { text: 'С новыми чатботами!' };
  assert.deepEqual(match(message), []);
  const entry = { lemma: 'чатбот', forms: ['чатботами', 'чатботах'] };
  dictionaries.setPersonal(new PersonalDictionary([entry]));
  assert.equal(match(message)[0].matchedText, 'новыми чатботами');
  assert.throws(() => new PersonalDictionary([entry, { lemma: 'другое', forms: ['чатботами'] }]));
  assert.throws(() => new PersonalDictionary([{ lemma: 'два слова', forms: ['словами'] }]));
  dictionaries.setPersonal(new PersonalDictionary([]));
  assert.deepEqual(match(message), []);
});

test('Wiktionary streaming importer selects Russian entries and removes stress without losing ё and й', async () => {
  const row = { word: 'тестёр', lang_code: 'ru', pos: 'noun', forms: [{ form: 'тестёрами', tags: ['plural'] }] };
  const lines = [row, row, { ...row, lang_code: 'en', word: 'пропуск' },
    { ...row, word: 'слово' }, { ...row, word: 'лайк', forms: [{ form: 'ла́йков', tags: ['plural'] }] }];
  const input = gzipSync(lines.map(item => JSON.stringify(item)).join('\n'));
  const result = await new WikiBuilder({ contains: lemma => lemma === 'слово' })
    .build(Readable.from([input.subarray(0, 48), input.subarray(48)]), '2026-12-13');
  assert.equal(gunzipSync(result).toString(), '2026-12-13\nлайков\tлайк\nтестёрами\tтестёр\n');
});

test('every Wiktionary reading survives compact indexing, including short forms, ё and homonyms', () => {
  const text = gunzipSync(wiki.archive).toString();
  let cursor = text.indexOf('\n') + 1;
  while (cursor < text.length) {
    const word = text.slice(cursor, text.indexOf('\t', cursor));
    const lemmas = wiki.current.lemmas(word);
    assert.ok(lemmas.length, word);
    for (const lemma of lemmas) {
      const row = word + '\t' + lemma + '\n';
      assert.ok(text.startsWith(row, cursor), word);
      cursor += row.length;
    }
    assert.ok(!text.startsWith(word + '\t', cursor), word);
  }
});

test('a Wiktionary update survives restart, rollback and damaged downloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'spektr-wiki-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.bin');
  const data = gunzipSync(wiki.archive);
  const old = gzipSync(Buffer.concat([Buffer.from('2025-01-01'), data.subarray(10)]));
  const updates = new WikiUpdates(old, 768);
  const table = Wiktionary.prepare(wiki.archive);
  const transfer = [table.data.buffer, table.rows.buffer, table.starts.buffer];
  const prepared = structuredClone({ archive: wiki.archive, table }, { transfer });
  assert.equal(await updates.refresh(file, async () => prepared), true);
  assert.equal(await updates.refresh(file, async () => old), false);
  await assert.rejects(updates.refresh(file, async () => Buffer.from('bad')));
  const restored = new WikiUpdates(old, 768);
  assert.equal(await restored.restore(file), true);
  assert.equal(restored.current.date, wiki.current.date);
  const bad = await readFile(file);
  bad[90] ^= 1;
  await writeFile(file, bad);
  assert.equal(await restored.restore(file), false);
});
