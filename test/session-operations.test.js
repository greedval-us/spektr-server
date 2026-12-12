import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionOperations } from '../src/modules/sessions/application/operations.ts';

test('only identical removals share work, and failure releases just that account', async () => {
  const gate = Promise.withResolvers();
  const operations = new SessionOperations(name => ({ pendingRemoval: async () => name === 'a' }));
  const first = operations.run('a', 'remove', () => gate.promise, 'old');
  assert.equal(operations.run('a', 'remove', assert.fail, 'old'), first);
  assert.throws(() => operations.run('a', 'remove', assert.fail, 'new'), { code: 'ABORTED' });
  assert.throws(() => operations.run('a', 'connect', assert.fail), { participationReason: 'session_busy' });
  assert.equal(await operations.run('b', 'connect', () => 'connected'), 'connected');
  gate.reject(new Error('offline'));
  await assert.rejects(first, /offline/);
  await assert.rejects(operations.run('a', 'participate', assert.fail), { participationReason: 'session_busy' });
  assert.equal(await operations.run('a', 'remove', (_, pending) => pending, 'new'), true);
});
