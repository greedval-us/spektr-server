import assert from 'node:assert/strict';
import test from 'node:test';
import { LemmaIndex, LemmaText } from '../src/contracts/lemma-index.ts';
import { Vocabulary, PersonalDictionary } from '../src/contracts/vocabulary.ts';

test('common words do not trigger a scan of every phrase, even with ambiguous anchors', () => {
  let comparisons = 0;
  const dictionary = { lemmas(word) {
    const readings = [word, word + 'а'];
    readings.includes = function (value) {
      comparisons++;
      return Array.prototype.includes.call(this, value);
    };
    return readings;
  } };
  const index = new LemmaIndex(dictionary);
  for (let i = 0; i < 5000; i++) index.add('строительство объекта ' + i, i);
  const message = 'строительство объекта 421';
  assert.deepEqual([...index.find(message)], [{ entry: 421, start: 0, end: message.length }]);
  assert.ok(comparisons < 100, String(comparisons));
});

test('a message is analyzed once across segments and repeated preview searches', () => {
  let lookups = 0;
  const dictionary = { lemmas(word) { lookups++; return [word]; } };
  const first = new LemmaIndex(dictionary);
  const second = new LemmaIndex(dictionary);
  first.add('дом', 1);
  second.add('сад', 2);
  const body = new LemmaText('дом сад дом');
  lookups = 0;
  assert.equal([...first.find(body)].length, 2);
  assert.equal([...second.find(body)].length, 1);
  assert.equal([...first.find(body)].length, 2);
  assert.equal(lookups, 3);
});

test('personal edits reanalyze only changed words including anchors, other tokens and removed aliases', () => {
  const calls = [];
  const primary = { lemmas(word) { calls.push(word); return [word]; } };
  const extra = { lemmas: () => [] };
  const vocabulary = entries => new Vocabulary(primary, extra, new PersonalDictionary(entries));
  const index = new LemmaIndex(vocabulary([]));
  index.add('чатботами дом', 1);
  index.add('дом чатботами', 2);
  index.add('многоэтажный дом', 3);
  index.add('бот дом', 4);
  const original = new LemmaText('бот дом чатбот');
  assert.deepEqual([...index.find(original)].map(m => m.entry), [4]);
  calls.length = 0;
  index.setDictionary(vocabulary([{ lemma: 'бот', forms: ['чатботами', 'чатбот'] }]));
  assert.deepEqual(calls, []);
  assert.deepEqual([...index.find(original)].map(m => m.entry).sort(), [1, 2, 4]);
  calls.length = 0;
  index.setDictionary(vocabulary([]));
  assert.deepEqual(calls.sort(), ['бот', 'чатботами']);
  assert.deepEqual([...index.find(original)].map(m => m.entry), [4]);
});

test('colliding anchors split and merge without losing any pattern or reading', () => {
  const primary = { lemmas: word => [word] };
  const extra = { lemmas: () => [] };
  const vocabulary = entries => new Vocabulary(primary, extra, new PersonalDictionary(entries));
  const index = new LemmaIndex(vocabulary([]));
  for (const key of ['дом', 'дома', 'домик', 'дом']) index.add(key, key);
  const matches = word => [...index.find(word)].map(hit => hit.entry).sort();
  index.setDictionary(vocabulary([{ lemma: 'дом', forms: ['дома', 'домик'] }]));
  assert.deepEqual(matches('домик'), ['дом', 'дом', 'дома', 'домик']);
  index.setDictionary(vocabulary([{ lemma: 'дом', forms: ['дома'] }]));
  assert.deepEqual(matches('дома'), ['дом', 'дом', 'дома']);
  assert.deepEqual(matches('домик'), ['домик']);
  index.setDictionary(vocabulary([]));
  assert.deepEqual(matches('дом'), ['дом', 'дом']);
  assert.deepEqual(matches('дома'), ['дома']);
});
