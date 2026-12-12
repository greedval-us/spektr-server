import assert from 'node:assert/strict';
import test from 'node:test';
import { planTransfer } from '../src/modules/sessions/application/chat-transfer.js';
import { independentTransfers } from '../src/modules/targets/domain/transfer.ts';

test('only independent peers can use batched transfer', () => {
  const peers = Array.from({ length: 8 }, (_, i) => ({
    chat_id: String(-1 - i), username: i < 2 ? 'duplicate' : 'group' + i, title: 'Group ' + i, fromSnapshot: true,
  }));
  const target = (i, overrides) => ({
    id: String(i), status: 'left', account: null, target_kind: 'username',
    chat_id: peers[i].chat_id, target_value: peers[i].username, ...overrides,
  });
  const known = [
    target(2, { chat_id: '-100' }), target(3, { status: 'assigned', account: 'active' }),
    target(4), target(4, { target_kind: 'invite_hash', target_value: 'old' }),
    target(5, { target_value: 'renamed' }), target(6),
  ];
  assert.deepEqual(independentTransfers(peers, known).map(row => row.chat_id), ['-7', '-8']);
});

const chat = { chat_id: '-10', username: 'current', fromSnapshot: true };
const privateLink = { target_kind: 'invite_hash', target_value: 'original', status: 'left', chat_id: '-10' };
const currentName = { target_kind: 'username', target_value: 'current', status: 'left', chat_id: '-10' };
const reserved = { ...privateLink, status: 'awaiting_approval' };

test('a reservation outranks the current public name and a previously verified link', () => {
  assert.equal(planTransfer(chat, [privateLink, currentName, reserved], false).row, reserved);
  assert.equal(planTransfer(chat, [privateLink, currentName], false).row, currentName);
});

test('a reused username cannot replace an invitation or a chat without a link', () => {
  const old = { ...currentName, target_value: 'old' };
  assert.deepEqual(planTransfer(chat, [privateLink], false), { tryUsername: true, row: privateLink });
  assert.deepEqual(planTransfer(chat, [privateLink], true), { tryUsername: false, row: privateLink });
  assert.equal(planTransfer(chat, [old], true).row, undefined);
  assert.equal(planTransfer({ ...chat, username: null, fromSnapshot: false }, [old], false).row, old);
});
