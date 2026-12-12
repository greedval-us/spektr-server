import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverInviteOwner } from '../src/modules/targets/infrastructure/telegram/invite-coverage.js';

const reference = { kind: 'invite_hash', value: 'FixtureHash', chatId: '' };
const candidate = { accountName: 'worker', userId: '1' };
const paused = { accountName: 'paused', userId: '2' };
const other = { accountName: 'other', userId: '3' };
const absent = { status: 'not_joined', chatId: '' };

function fixture(inspect) {
  const sessions = [candidate, paused, other];
  const requests = [];
  const monitor = {
    targetAccount(name) {
      return {
        userId: sessions.find(session => session.accountName === name).userId,
        inspect(input) {
          assert.deepEqual(input, reference);
          requests.push(name);
          return inspect(name);
        },
      };
    },
  };
  return {
    requests,
    discover: options => discoverInviteOwner({ monitor, sessions, reference, candidateName: candidate.accountName, ...options }),
  };
}

test('an invite with no public chat ID can identify a member that does not take assignments', async () => {
  const { discover, requests } = fixture(name => name === paused.accountName ? { status: 'joined', chatId: '-101' } : absent);
  assert.deepEqual(await discover(), { chatId: '-101', owner: paused });
  assert.deepEqual(requests, ['paused']);
});

test('a peek supplies the chat ID for snapshot comparison; absence requires checking the other sessions', async () => {
  const peek = fixture(() => ({ status: 'not_joined', chatId: '-102' }));
  assert.deepEqual(await peek.discover(), { chatId: '-102', owner: null });
  const negative = fixture(() => absent);
  assert.deepEqual(await negative.discover(), { chatId: '', owner: null });
  assert.deepEqual(negative.requests, ['paused', 'other']);
});

test('a flood wait is recorded against its origin and repeated checks defer without contacting Telegram', async () => {
  const waits = [];
  const flood = Object.assign(new Error('private details'), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 300 });
  const { discover, requests } = fixture(() => { throw flood; });
  const options = { onRateLimit: (session, error) => waits.push([session, error.retryAfterSeconds]) };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(discover(options), error => error.code === 'UNAVAILABLE' && error.retryable &&
      !error.message.includes('private') && error.retryAfterSeconds === undefined);
  }
  assert.deepEqual(waits, [[paused, 300]]);
  assert.deepEqual(requests, ['paused']);
});

test('a persisted wait, unknown response or unreachable session cannot authorize a new join', async () => {
  const blocked = fixture(() => absent);
  await assert.rejects(blocked.discover({ canInspect: () => false }), { code: 'UNAVAILABLE', retryable: true });
  assert.deepEqual(blocked.requests, []);
  for (const response of [{ status: 'joined', chatId: '' }, { status: 'unknown', chatId: '' }]) {
    const { discover, requests } = fixture(() => response);
    await assert.rejects(discover(), { code: 'UNAVAILABLE' });
    assert.deepEqual(requests, ['paused']);
  }
  const lost = fixture(() => { throw new Error('lost connection'); });
  await assert.rejects(lost.discover(), { code: 'UNAVAILABLE' });
  assert.deepEqual(lost.requests, ['paused']);
});
