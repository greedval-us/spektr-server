import assert from 'node:assert/strict';
import test from 'node:test';
import { createCaptureApplication } from '../src/modules/capture/application/service.ts';

const selection = { accountName: 'reader', userId: '9007199254740993', chatIds: ['-10'] };

test('capture rejects stale or invalid commands before starting a transaction', async () => {
  const service = createCaptureApplication({ transaction: () => assert.fail('unexpected write') });
  await assert.rejects(service.assign({ ...selection, scenarioId: '8' }), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(service.assign({ ...selection, paused: true, expected: [
    { chatId: '-20', paused: false, scenarioId: '' },
  ] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.remove({ id: '1' }), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(service.save({ name: ' ', minPriority: 0, collectionId: '1' }), { code: 'INVALID_ARGUMENT' });
});

test('a failed commit never publishes capture settings and does not block later edits', async () => {
  const { accountName, userId, chatIds } = selection;
  const policy = { account: accountName, userId, chatId: chatIds[0], paused: true };
  const transaction = {
    async assign(command) {
      assert.deepEqual(command.expected.get(chatIds[0]), commandInput.expected[0]);
      return { result: {}, accounts: [accountName] };
    },
    async revisions(accounts) {
      assert.deepEqual(accounts, [accountName]);
      return new Map([[accountName, '1']]);
    },
    async policies() { return new Map([[accountName, [policy]]]); },
  };
  let failCommit = true;
  const service = createCaptureApplication({
    async transaction(run) {
      const result = await run(transaction);
      assert.equal(service.canRead(accountName, userId, chatIds[0]), true);
      if (failCommit) throw new Error('commit failed');
      return result;
    },
    async revisions() { return new Map(); },
    async policies() { return new Map(); },
  });
  const commandInput = { ...selection, paused: true, expected: [{ chatId: chatIds[0], paused: false, scenarioId: '' }] };
  await assert.rejects(service.assign(commandInput), /commit failed/);
  assert.equal(service.canRead(accountName, userId, chatIds[0]), true);
  failCommit = false;
  await service.assign(commandInput);
  assert.equal(service.canRead(accountName, userId, chatIds[0]), false);
  await service.refresh();
  assert.equal(service.canRead(accountName, userId, chatIds[0]), true);
});
