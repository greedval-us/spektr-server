import assert from 'node:assert/strict';
import test from 'node:test';
import { planTransfer } from '../src/modules/sessions/application/chat-transfer.js';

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
