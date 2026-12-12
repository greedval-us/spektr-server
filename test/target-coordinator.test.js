import assert from 'node:assert/strict';
import test from 'node:test';
import { JoinCoordinator } from '../src/modules/targets/application/join-coordinator.ts';
import { removalSelection } from '../src/modules/targets/application/commands.ts';

const work = { id: '9', accountName: 'reader' };

function fixture({ replaced = false, removed = false } = {}) {
  const steps = [];
  const row = { id: work.id, account: null, target_kind: 'username', target_value: 'group', status: 'pending', chat_id: null };
  const reader = { accountName: 'reader', userId: '7' };
  const controller = new AbortController();
  const account = {
    userId: reader.userId,
    async inspect() {
      steps.push('inspect');
      return { status: 'not_joined', chatId: '-30' };
    },
    async join(reference, reserve) {
      assert.equal(await reserve(), true);
      steps.push('join');
      return { status: 'joined', chatId: reference.chatId };
    },
  };
  const store = {
    signal: controller.signal,
    async claim(userId, inspecting) {
      assert.equal(userId, reader.userId);
      steps.push(inspecting ? 'preflight' : 'claim');
      return inspecting ? row : { ...row, status: 'joining', account: reader.accountName };
    },
    async lockInspection() { steps.push('lock'); },
    async cancelRemovedAlias(_row, chatId) { return removed && chatId === '-30'; },
    async cover() { return null; },
    async offlineUnknown() { return false; },
    async defer() { return null; },
    async hasOtherApproval() { return false; },
    async releaseAlias() { steps.push('release'); },
    claimed(current) {
      return {
        async save(status, chatId) {
          steps.push(status);
          return { ...current, status, chat_id: chatId };
        },
        async reserveAttempt() { steps.push('reserve'); return true; },
      };
    },
  };
  const coordinator = new JoinCoordinator(
    { withLocks: async (_work, run) => run(store) },
    { account(name, signal) {
      assert.equal(name, reader.accountName);
      assert.equal(signal, controller.signal);
      return account;
    } },
    {
      online: () => [replaced && steps.includes('inspect') ? { ...reader, userId: '8' } : reader],
      savedAndOnline: async () => [reader.accountName],
      ready: () => true,
    },
  );
  return { coordinator, steps };
}

test('the coordinator verifies a peer before claiming and reserving a submission', async () => {
  const { coordinator, steps } = fixture();
  const result = await coordinator.join(work);
  assert.equal(result.status, 'joined');
  assert.equal(result.chatId, '-30');
  assert.deepEqual(steps, ['preflight', 'lock', 'inspect', 'release', 'claim', 'joining', 'reserve', 'join', 'joined']);
});

test('a replaced identity, a removed alias or a read-only inspection cannot reach a submission', async () => {
  for (const [options, status] of [[{ replaced: true }, 'pending'], [{ removed: true }, 'removed'], [{ readOnly: true }, 'pending']]) {
    const { coordinator, steps } = fixture(options);
    const result = await coordinator.join({ ...work, readOnly: options.readOnly });
    assert.equal(result.status, status);
    assert.deepEqual(steps, ['preflight', 'lock', 'inspect']);
  }
});

test('removal retains explicit unassigned expectations and rejects mixed selectors', () => {
  assert.deepEqual(removalSelection({ id: '9' }), { id: '9' });
  const unassigned = { id: '9', expectedAccountName: '', expectedChatId: '' };
  assert.deepEqual(removalSelection(unassigned), unassigned);
  for (const input of [{ id: '9', expectedUserId: '7' }, { id: '9', accountName: 'reader' },
    { accountName: 'reader', chatId: '-30', expectedChatId: '-30', expectedUserId: '7' }]) {
    assert.throws(() => removalSelection(input), { code: 'INVALID_ARGUMENT' });
  }
});
