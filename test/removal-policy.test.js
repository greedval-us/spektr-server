import assert from 'node:assert/strict';
import test from 'node:test';
import { removalOutcome, removalFailure } from '../src/modules/targets/domain/removal-policy.ts';
import { executeRemoval } from '../src/modules/targets/application/removal.ts';

test('absence is final only after pending approval has been ruled out', () => {
  assert.equal(removalOutcome('absent', false).status, 'removed');
  assert.equal(removalOutcome('left', true).status, 'removed');
  assert.deepEqual(removalOutcome('absent', true), { status: 'removing', delay: 900, reason: null });
  assert.equal(removalOutcome('owner').reason, 'owner');
  assert.equal(removalOutcome('blocked').reason, 'restricted');
  assert.equal(removalOutcome('identity_conflict').status, 'remove_failed');
  assert.equal(removalOutcome('retained').delay, 60);
});

test('temporary errors are retried, rate limits block the account, and unknown failures propagate', () => {
  assert.deepEqual(removalFailure({ code: 'UNAVAILABLE' }), { status: 'removing', delay: 60, reason: null });
  assert.deepEqual(removalFailure({ code: 'RESOURCE_EXHAUSTED', retryable: true, retryAfterSeconds: 123 }),
    { status: 'removing', delay: 123, reason: null, blockAccount: true });
  assert.equal(removalFailure({ code: 'PERMISSION_DENIED', retryable: false }).reason, 'restricted');
  assert.equal(removalFailure({ code: 'UNAVAILABLE', retryable: false }).reason, 'failed');
  const error = new Error('storage');
  assert.throws(() => removalFailure(error), cause => cause === error);
});

test('the removal service persists approval changes before completing a departure and never mutates the job', async () => {
  const calls = [];
  const job = Object.freeze({ account: 'reader', telegram_user_id: '27', chat_id: '-9', check_approval: true });
  const store = {
    async clearApproval() { calls.push('clear'); },
    async complete(id) { calls.push(['complete', id]); },
    async reschedule(result) { calls.push(result.reason); },
  };
  const account = { userId: '27', async leaveGroup(id, beforeLeave) {
    await beforeLeave();
    calls.push(['leave', id]);
    return 'absent';
  } };
  await executeRemoval(job, store, () => account);
  await executeRemoval(job, store, () => ({ ...account, userId: '28' }));
  assert.deepEqual(calls, ['clear', ['leave', '-9'], ['complete', '-9'], 'identity_conflict']);
});
