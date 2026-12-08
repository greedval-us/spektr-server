import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRules } from '../src/rules/index.js';

test('matches all literal substrings in configuration order and returns trimmed rules', () => {
  const match = compileRules([
    { kind: 'phrase', value: '  Café  ', priority: 0 },
    { kind: 'sender', value: '9007199254740993', priority: 2147483647 },
    { kind: 'phrase', value: 'Срочно', priority: 8 },
    { kind: 'phrase', value: 'a.b', priority: 5 },
  ]);
  assert.deepEqual(match({ text: 'CAFE\u0301! БЕССРОЧНО, aXb', senderId: '9007199254740993' }), [
    { kind: 'phrase', value: 'Café', priority: 0 },
    { kind: 'sender', value: '9007199254740993', priority: 2147483647 },
    { kind: 'phrase', value: 'Срочно', priority: 8 },
  ]);
  assert.deepEqual(match({ caption: 'A.B!', senderId: null }), [
    { kind: 'phrase', value: 'a.b', priority: 5 },
  ]);
});

test('matches senders exactly, independently of text or caption', () => {
  const match = compileRules([
    { kind: 'sender', value: '9007199254740993', priority: 1 },
    { kind: 'phrase', value: '9', priority: 1 },
  ]);
  assert.deepEqual(match({ senderId: '9007199254740993', text: '' }), [
    { kind: 'sender', value: '9007199254740993', priority: 1 },
  ]);
  for (const senderId of [null, undefined, '9007199254740992', 9007199254740992, '09007199254740993']) {
    assert.deepEqual(match({ senderId, caption: '' }), []);
  }
});

test('rejects malformed rules and out-of-range priorities', () => {
  const base = { kind: 'phrase', value: 'water', priority: 0 };
  assert.throws(() => compileRules({ rules: [base] }), TypeError);
  for (const rule of [null, {}, [], { ...base, kind: 'regex' }, { ...base, value: '  ' }, { ...base, value: 42 },
    { ...base, regex: true }, ...[-1, 2147483648, 0.5, undefined, '1'].map(priority => ({ ...base, priority }))]) {
    assert.throws(() => compileRules([rule]), TypeError, JSON.stringify(rule));
  }
  for (const value of ['0', '-1', '042', '+42', '42\n', '', 42, '4.2']) {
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
