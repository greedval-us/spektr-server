import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessageCollector } from '../src/collector.js';
import { compileRules } from '../src/rules/index.js';

test('collects only matches and keeps the previous rule snapshot if a refresh fails', async () => {
  const fallback = { kind: 'phrase', value: 'резерв', priority: 1 };
  const phrase = { kind: 'phrase', value: 'Срочно', priority: 4 };
  const sender = { kind: 'sender', value: '9007199254740993', priority: 12 };
  const message = {
    account: 'reader',
    chatId: '-1001234567890',
    text: 'СРОЧНО нужна помощь',
    senderId: sender.value,
    details: { version: 1, chat: { title: 'Группа' } },
  };
  let stored = null;
  const saved = [];
  const collector = createMessageCollector({
    loadRules: async () => stored,
    fallbackMatchRules: compileRules([fallback]),
    saveMessage: async (value, matches) => saved.push({ value, matches }),
  });

  await collector.refreshRules();
  await collector.receive(message);
  await collector.receive({ ...message, text: 'резерв' });
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[fallback]]);

  stored = [phrase, sender];
  await collector.refreshRules();
  await collector.receive(message);
  await collector.receive({ ...message, senderId: null });
  await collector.receive({ ...message, text: '' });
  await collector.receive({ ...message, text: 'резерв', senderId: null });
  assert.equal(saved[0].value, message);
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[phrase, sender], [phrase], [sender]]);

  stored = [phrase, { ...phrase, value: ' срочно ', priority: 7 }, sender];
  await collector.refreshRules();
  await collector.receive(message);
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[{ ...phrase, priority: 7 }, sender]]);

  stored = [{ ...phrase, priority: -1 }];
  await assert.rejects(collector.refreshRules(), /priority/);
  await collector.receive(message);
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[{ ...phrase, priority: 7 }, sender]]);

  stored = [];
  await collector.refreshRules();
  await collector.receive({ ...message, text: 'резерв' });
  assert.deepEqual(saved, []);
});
