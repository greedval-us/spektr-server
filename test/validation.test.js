import assert from 'node:assert/strict';
import test from 'node:test';
import { isNegativeId } from '../src/validation.js';
import { positiveId, requireAccountName, requireChatId } from '../src/request-validation.js';

test('chat IDs must be canonical negative int64 strings, including the exact minimum', () => {
  for (const id of ['-1', '-9007199254740993', '-9223372036854775808']) {
    assert.equal(isNegativeId(id), true);
    requireChatId(id);
  }
  for (const id of ['-9223372036854775809', '-10000000000000000000', '1', '-0', '-01', '-1.0', ' -1', -1, -1n, null]) {
    assert.equal(isNegativeId(id), false);
    assert.throws(() => requireChatId(id), { code: 'INVALID_ARGUMENT' });
  }
});

test('the target API preserves exact positive IDs and rejects unsafe account names', () => {
  assert.equal(positiveId('9223372036854775807'), '9223372036854775807');
  for (const id of ['9223372036854775808', '0', '01', '-1', 1]) {
    assert.throws(() => positiveId(id), { code: 'INVALID_ARGUMENT' });
  }
  requireAccountName('alpha_1');
  for (const name of ['../alpha', 'con', 'UPPER', '', null]) {
    assert.throws(() => requireAccountName(name), { code: 'INVALID_ARGUMENT' });
  }
});
