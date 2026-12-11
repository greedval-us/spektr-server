import assert from 'node:assert/strict';
import test from 'node:test';
import { safeError } from '../src/telegram/group-errors.js';

test('known Telegram reasons take precedence over fallback codes and never expose raw error text', () => {
  for (const [errorMessage, code, reason] of [
    ['INVITE_HASH_EXPIRED', 'NOT_FOUND', 'expired_invite'],
    ['CHANNEL_PRIVATE', 'PERMISSION_DENIED', undefined],
    ['FROZEN_PARTICIPANT_MISSING', 'PERMISSION_DENIED', 'account_frozen'],
    ['PEER_FLOOD', 'PERMISSION_DENIED', 'restricted'],
    ['STARS_PAYMENT_REQUIRED', 'FAILED_PRECONDITION', 'payment_required'],
    ['USERS_TOO_MUCH', 'RESOURCE_EXHAUSTED', 'group_full'],
  ]) {
    const error = safeError({ errorMessage, code: 401 });
    assert.equal(error.code, code);
    assert.equal(error.failureReason, reason);
    assert.equal(error.retryable, false);
    assert.ok(!error.message.includes(errorMessage));
    assert.equal(safeError(error), error);
  }
  assert.equal(safeError({ errorMessage: 'constructor' }).code, 'UNAVAILABLE');
  assert.equal(safeError({ errorMessage: 'FLOOD_WAIT_35' }).retryAfterSeconds, 35);
  assert.equal(safeError({ errorMessage: 'CHANNELS_TOO_MUCH' }).accountAtCapacity, true);
  assert.equal(safeError({ name: 'TimeoutError' }).code, 'DEADLINE_EXCEEDED');
});
