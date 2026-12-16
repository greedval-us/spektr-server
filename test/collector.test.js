import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessageCollector } from '../src/modules/matches/application/collector.js';
import { compileRules } from '../src/modules/rules/domain/index.js';

test('unchanged revisions skip rule loads and a failed compilation never acknowledges a revision', async () => {
  let revision = null;
  let loads = 0;
  const collector = createMessageCollector({
    readRevision: async () => revision,
    loadRules: async () => ++loads === 2 ? [{}] : [],
  });
  await collector.refreshRules();
  await collector.refreshRules();
  assert.equal(loads, 1);
  revision = '1';
  await assert.rejects(collector.refreshRules(), TypeError);
  await collector.refreshRules();
  await collector.refreshRules();
  assert.equal(loads, 3);
});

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
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[{ ...fallback, matchedText: 'резерв' }]]);

  stored = [phrase, sender];
  await collector.refreshRules();
  await collector.receive(message);
  await collector.receive({ ...message, senderId: null });
  await collector.receive({ ...message, text: '' });
  await collector.receive({ ...message, text: 'резерв', senderId: null });
  assert.equal(saved[0].value, message);
  const phraseMatch = { ...phrase, matchedText: 'СРОЧНО' };
  const senderMatch = { ...sender, matchedText: sender.value };
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[phraseMatch, senderMatch], [phraseMatch], [senderMatch]]);

  stored = [phrase, { ...phrase, value: ' срочно ', priority: 7 }, sender];
  await collector.refreshRules();
  await collector.receive(message);
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[{ ...phraseMatch, priority: 7 }, senderMatch]]);

  stored = [{ ...phrase, priority: -1 }];
  await assert.rejects(collector.refreshRules(), /priority/);
  await collector.receive(message);
  assert.deepEqual(saved.splice(0).map(row => row.matches), [[{ ...phraseMatch, priority: 7 }, senderMatch]]);

  stored = [];
  await collector.refreshRules();
  assert.equal(collector.hasRules(), false);
  await collector.receive({ ...message, text: 'резерв' });
  assert.deepEqual(saved, []);
});

test('passes the metadata and original evidence of each matching catalog entry to storage', async () => {
  const first = {
    kind: 'phrase', value: 'связь', priority: 1, ruleId: '5',
    collectionId: '13', collectionName: 'Техника', comment: 'средства связи',
  };
  const second = { ...first, priority: 4, ruleId: '8', collectionId: '14', collectionName: 'Профессии', comment: '' };
  const sender = { kind: 'sender', value: '123', priority: 6, ruleId: '123', comment: 'автор' };
  const saved = [];
  const collector = createMessageCollector({
    loadRules: async () => [first, second, sender],
    fallbackMatchRules: compileRules([]),
    saveMessage: async (_message, matches) => saved.push(matches),
  });
  await collector.refreshRules();
  await collector.receive({ caption: 'Проблемы со Связью', senderId: '123' });
  assert.deepEqual(saved, [[
    { ...first, matchedText: 'Связью' },
    { ...second, matchedText: 'Связью' },
    { ...sender, matchedText: '123' },
  ]]);
});
