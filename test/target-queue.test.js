import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createTargetQueue } from '../src/targets/target-queue.js';

const sessions = [{ accountName: 'first', userId: '1' }, { accountName: 'second', userId: '2' }];

test('target removal and shared chat cleanup refresh memberships before another join is reserved', async () => {
  const events = [];
  let removal = true;
  const processNext = createTargetQueue({
    connectedSessions: () => sessions,
    refreshSessionMemberships: session => events.push(session.accountName),
    processRemoval: async () => removal,
    reconcileShared: async online => {
      assert.deepEqual(online, sessions);
      events.push('shared');
      return true;
    },
    onMembershipsChanged: async () => {
      await flush();
      events.push('changed');
    },
    reserve: () => assert.fail('cleanup must finish the current iteration'),
  });
  assert.equal(await processNext(), true);
  assert.deepEqual(events, ['first', 'second', 'changed']);
  removal = false;
  assert.equal(await processNext(), true);
  assert.deepEqual(events, ['first', 'second', 'changed', 'first', 'second', 'shared', 'changed']);
});

test('idle checks refresh a lone account and only classified join failures count as processed work', async () => {
  const refreshed = [];
  let work, error;
  const processNext = createTargetQueue({
    connectedSessions: () => [sessions[0]],
    refreshSessionMemberships: session => refreshed.push(session.userId),
    processRemoval: async () => false,
    reconcileShared: () => assert.fail('a single account has no shared chats'),
    reserve: async () => work,
    join: async item => {
      assert.deepEqual(item, { id: '3', accountName: 'first', readOnly: true });
      throw error;
    },
  });
  assert.equal(await processNext(), false);
  assert.deepEqual(refreshed, ['1']);
  work = { id: '3', accountName: 'first', readOnly: true };
  error = Object.assign(new Error(), { code: 'ABORTED' });
  assert.equal(await processNext(), true);
  error = new Error('unexpected failure');
  await assert.rejects(processNext(), error);
});
