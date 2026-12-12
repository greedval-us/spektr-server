import assert from 'node:assert/strict';
import test from 'node:test';
import { nextJoinAction, joinClaimed } from '../src/modules/targets/application/claimed-join.ts';

test('selects the claimed target action from status, identity and inspection', () => {
  for (const status of ['failed', 'joined', 'already_member', 'left', 'needs_invite']) {
    assert.equal(nextJoinAction(status, ''), 'complete');
  }
  assert.equal(nextJoinAction('awaiting_approval', '-1'), 'check-approval');
  assert.equal(nextJoinAction('joining', '-1'), 'inspect');
  assert.equal(nextJoinAction('joining', '-1', { status: 'joined', chatId: '-1' }), 'record-membership');
  assert.equal(nextJoinAction('joining', '', { status: 'not_joined', chatId: '-1' }), 'join');
  assert.throws(() => nextJoinAction('joining', '-1', { status: 'joined', chatId: '-2' }), { code: 'FAILED_PRECONDITION' });
});

test('a deferred attempt keeps the reservation and never records a submission', async () => {
  const events = [];
  const row = { id: '1', status: 'joining', target_kind: 'username', target_value: 'example', chat_id: '-10' };
  const store = {
    async save(status, chatId) { events.push([status, chatId]); return { ...row, status }; },
    async reserveAttempt() { events.push('reserve attempt'); return false; },
  };
  const account = {
    async inspect() { return { status: 'not_joined', chatId: '-10' }; },
    async join(reference, reserve) {
      assert.equal(reference.chatId, '-10');
      assert.equal(await reserve(), false);
      return { status: 'deferred' };
    },
  };
  assert.deepEqual(await joinClaimed(row, account, store), row);
  assert.deepEqual(events, [['joining', '-10'], 'reserve attempt']);
});
