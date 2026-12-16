import assert from 'node:assert/strict';
import test from 'node:test';
import { LiteralIndex } from '../src/modules/rules/domain/literal-index.ts';

test('packed transitions preserve every earliest substring, duplicate terminal and suffix', () => {
  const keys = ['яблоко', 'яблок', 'блок', 'ко', 'к', 'блок', '🍏', '🍏🍎', '🍎', '🍎блок'];
  let level = [''];
  for (let depth = 1; depth <= 6; depth++) {
    level = level.flatMap(prefix => ['а', 'б', 'в'].map(letter => prefix + letter));
    keys.push(...level);
  }
  const entries = keys.map((key, order) => ({ key, order }));
  const index = new LiteralIndex(entries);
  for (const body of ['🍏🍎блок яблоко 🍎', 'абавабвааббвваба', 'б'.repeat(15), '😃', ...level]) {
    const hits = new Map();
    index.search(body, hits);
    let count = 0;
    for (const entry of entries) {
      const start = body.indexOf(entry.key);
      if (start < 0) continue;
      count++;
      assert.deepEqual(hits.get(entry), { start, end: start + entry.key.length });
    }
    assert.equal(hits.size, count);
  }
});
