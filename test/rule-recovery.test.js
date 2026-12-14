import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';

test('persistent catalog failure rejects deliveries without advancing processing or flooding storage', async t => {
  t.mock.method(console, 'warn', () => {});
  let loads = 0;
  const collector = createMessageCollector({
    async loadRules() {
      if (++loads === 1) return [{ kind: 'phrase', value: 'old', priority: 1 }];
      throw Error('offline');
    },
    saveMessage: assert.fail, processed: assert.fail,
  });
  await collector.refreshRules();
  await collector.rulesChanged();
  const deliver = () => collector.receive({ text: 'old' });
  await Promise.all([assert.rejects(deliver(), /offline/), assert.rejects(deliver(), /offline/)]);
  await assert.rejects(deliver(), /pending/);
  assert.equal(loads, 3);
});
