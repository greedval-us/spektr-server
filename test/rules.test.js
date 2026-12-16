import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRules } from '../src/modules/rules/domain/index.js';

test('suffixes, overlaps, mixed case and Russian lemmas preserve catalog order and evidence', () => {
  const raw = ['he', 'she', 'hers', 'искра', '👩‍💻', 'café', 'искра'].map((value, i) =>
    ({ kind: 'phrase', value, priority: i, ruleId: String(i + 1), collectionId: i < 6 ? '1' : '2' }));
  const match = compileRules(raw, { combineDuplicates: true });
  const message = { text: 'İ 👩‍💻 uSHErs Cafe\u0301 Искрами искра' };
  assert.deepEqual(match(message).map(m => m.matchedText), ['HE', 'SHE', 'HErs', 'Искрами', '👩‍💻', 'Cafe\u0301', 'Искрами']);
  assert.deepEqual(match(message, () => true, '2').map(m => m.ruleId), ['7']);
  assert.deepEqual(match(message, r => r.priority > 1, '1').map(m => m.ruleId), ['3', '4', '5', '6']);
  assert.deepEqual(match({ text: 'суперискра Искрами' })[0].matchedText, 'искра');
});

test('short Russian words inflect and still respect boundaries', () => {
  const match = value => compileRules([{ kind: 'phrase', value, priority: 0 }]);
  assert.equal(match('гора')({ text: 'горы' })[0].matchedText, 'горы');
  assert.equal(match('гора')({ text: 'гора' })[0].matchedText, 'гора');
  assert.equal(match('школа')({ text: 'школ' })[0].matchedText, 'школ');
  assert.equal(match('ветка')({ text: 'ветки' })[0].matchedText, 'ветки');
  assert.deepEqual(match('школа')({ text: 'подшколы школы2 школы_1' }), []);
});

test('minimum priority applies to every phrase and sender hit even without a capture predicate', () => {
  const match = compileRules([
    { kind: 'phrase', value: 'мост', priority: 2, ruleId: '1', collectionId: '8' },
    { kind: 'phrase', value: 'ветка', priority: 4, ruleId: '2', collectionId: '8' },
    { kind: 'sender', value: '42', priority: 3, ruleId: '42', collectionId: '8' },
    { kind: 'sender', value: '42', priority: 5, ruleId: '42', collectionId: '9' },
  ], { combineDuplicates: true });
  const message = { text: 'мост и ветки', senderId: '42' };
  const values = (collection, minimum) => match(message, undefined, collection, minimum).map(rule => rule.value);
  assert.deepEqual(values('8', 4), ['ветка']);
  assert.deepEqual(values('8', 5), []);
  assert.deepEqual(values(undefined, 4), ['ветка', '42']);
  assert.deepEqual(values('9', 5), ['42']);
});

test('unrelated rules are not visited by the capture predicate', () => {
  const raw = Array.from({ length: 5000 }, (_, i) => ({ kind: 'sender', value: String(i + 1), priority: 1 }));
  const match = compileRules([...raw, { kind: 'phrase', value: 'demo', priority: 2 }]);
  const visited = [];
  match({ text: 'other', senderId: '321' }, rule => visited.push(rule.value));
  assert.deepEqual(visited, ['321']);
});

test('matches all literal substrings in configuration order and returns trimmed rules', () => {
  const match = compileRules([
    { kind: 'phrase', value: '  Café  ', priority: 0 },
    { kind: 'sender', value: '9007199254740993', priority: 2147483647 },
    { kind: 'phrase', value: 'Срочно', priority: 8 },
    { kind: 'phrase', value: 'a.b', priority: 5 },
  ]);
  assert.deepEqual(match({ text: 'CAFE\u0301! БЕССРОЧНО, aXb', senderId: '9007199254740993' }), [
    { kind: 'phrase', value: 'Café', priority: 0, matchedText: 'CAFE\u0301' },
    { kind: 'sender', value: '9007199254740993', priority: 2147483647, matchedText: '9007199254740993' },
    { kind: 'phrase', value: 'Срочно', priority: 8, matchedText: 'СРОЧНО' },
  ]);
  assert.deepEqual(match({ caption: 'A.B!', senderId: null }), [
    { kind: 'phrase', value: 'a.b', priority: 5, matchedText: 'A.B' },
  ]);
});

test('matches senders exactly, independently of text or caption', () => {
  const match = compileRules([
    { kind: 'sender', value: '9007199254740993', priority: 1 },
    { kind: 'phrase', value: '9', priority: 1 },
  ]);
  assert.deepEqual(match({ senderId: '9007199254740993', text: '' }), [
    { kind: 'sender', value: '9007199254740993', priority: 1, matchedText: '9007199254740993' },
  ]);
  for (const senderId of [null, undefined, '9007199254740992', 9007199254740992, '09007199254740993']) {
    assert.deepEqual(match({ senderId, caption: '' }), []);
  }
});

test('reports the first related Russian word in its original spelling', () => {
  const rule = { kind: 'phrase', value: 'связь', priority: 4 };
  const match = compileRules([rule]);
  for (const [caption, matchedText] of [
    ['Пришёл СВЯЗИСТ, затем появилась связь', 'связь'],
    ['Пользуемся Связью', 'Связью'],
    ['Нет связи', 'связи'],
    ['İ, Cafe\u0301 и СВЯЗИ', 'СВЯЗИ'],
  ]) {
    assert.deepEqual(match({ caption }), [{ ...rule, matchedText }]);
  }
  assert.deepEqual(match({ text: 'связист, несвязистый, связист2' }), []);
  assert.equal(compileRules([{ ...rule, value: 'ель' }])({ text: 'ели' })[0].matchedText, 'ели');
  assert.deepEqual(compileRules([{ ...rule, value: 'школа' }])({ text: 'новой ШКОЛЫ' })[0].matchedText, 'ШКОЛЫ');
});

test('inflects every word in order and keeps original evidence once per rule', () => {
  for (const [value, surface] of [
    ['окно', 'окон'], ['детей', 'Ребёнком'], ['людям', 'человек'], ['идти', 'ШЁЛ'],
    ['новая стройка', 'новой стройке'], ['открытые окна', 'ОТКРЫТЫМИ ОКНАМИ'],
    ['маленькому ребёнку', 'маленьких детей'], ['идут в школу', 'шла в школу'],
    ['читать книгу', 'читающими книги'], ['красивый', 'красивее'], ['ёлка', 'Е\u0308лками'],
    ['купить 2 билета', 'купили 2 билета'], ['«синий дом»', '«синими домами»'],
  ]) {
    const rule = { kind: 'phrase', value, priority: 2 };
    const match = compileRules([rule]);
    assert.deepEqual(match({ caption: 'İ 🌍 ' + surface + ' и ' + value }), [{ ...rule, matchedText: surface }], value);
  }
});

test('ambiguous words support every dictionary reading without duplicate hits', () => {
  const rules = ['сталь', 'стать', 'стали'].map(value => ({ kind: 'phrase', value, priority: 1 }));
  const match = compileRules(rules);
  assert.deepEqual(match({ text: 'Стали стали' }).map(m => m.matchedText), ['Стали', 'Стали', 'Стали']);
});

test('keeps phrase order, internal spaces and punctuation', () => {
  const rule = { kind: 'phrase', value: 'радио связь', priority: 0 };
  const match = compileRules([rule]);
  assert.deepEqual(match({ text: 'Здесь РАДИО СВЯЗЬ есть' }), [{ ...rule, matchedText: 'РАДИО СВЯЗЬ' }]);
  for (const text of ['радио-связь', 'радио  связь', 'радио и связь', 'связью радио', 'радио, связи']) {
    assert.deepEqual(match({ text }), []);
  }
});

test('rejects malformed rules and out-of-range priorities', () => {
  const base = { kind: 'phrase', value: 'water', priority: 0 };
  assert.throws(() => compileRules({ rules: [base] }), TypeError);
  for (const rule of [null, {}, [], { ...base, kind: 'regex' }, { ...base, value: '  ' }, { ...base, value: 42 },
    { ...base, regex: true }, { ...base, collectionName: 'from file' },
    ...[-1, 2147483648, 0.5, undefined, '1'].map(priority => ({ ...base, priority }))]) {
    assert.throws(() => compileRules([rule]), TypeError, JSON.stringify(rule));
  }
  for (const value of ['0', '-1', '042', '+42', '42\n', '', 42, '4.2', '9223372036854775808', '1'.repeat(40)]) {
    assert.throws(() => compileRules([{ kind: 'sender', value, priority: 1 }]), TypeError);
  }
});

test('rejects duplicate normalized phrases or senders regardless of priority', () => {
  assert.throws(() => compileRules([
    { kind: 'phrase', value: ' Café ', priority: 5 },
    { kind: 'phrase', value: 'CAFE\u0301', priority: 1 },
  ]), /duplicate/i);
  assert.throws(() => compileRules([
    { kind: 'sender', value: '123', priority: 0 },
    { kind: 'sender', value: '123', priority: 1 },
  ]), /duplicate/i);
  assert.deepEqual(compileRules([])({ text: 'anything' }), []);
  assert.equal(compileRules([
    { kind: 'sender', value: '123', priority: 1 },
    { kind: 'phrase', value: '123', priority: 1 },
  ])({ text: '123', senderId: '123' }).length, 2);
});

test('the largest signed 64-bit sender ID survives compilation without rounding', () => {
  const value = '9223372036854775807';
  const match = compileRules([{ kind: 'sender', value, priority: 0 }]);
  assert.equal(match({ senderId: value })[0].value, value);
});

test('only anonymous duplicates merge and their highest priority does not mutate the input', () => {
  const first = Object.freeze({ kind: 'phrase', value: ' Café ', priority: 1 });
  const rows = [first, { ...first, value: 'cafe\u0301', priority: 4 },
    { ...first, ruleId: '7', collectionId: '1' }, { ...first, ruleId: '8', collectionId: '2' }];
  const match = compileRules(rows, { combineDuplicates: true });
  assert.equal(match.ruleCount, 3);
  assert.deepEqual(match({ text: 'CAFÉ' }).map(({ ruleId, value, priority }) => [ruleId, value, priority]),
    [[undefined, 'Café', 4], ['7', 'Café', 1], ['8', 'Café', 1]]);
  assert.equal(first.priority, 1);
  assert.throws(() => compileRules([first, { ...first, priority: -1 }]), /rules\[1\].priority/);
});
