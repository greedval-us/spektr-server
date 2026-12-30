import { isOperationError } from '../src/modules/targets/domain/target.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createTargetQueue } from '../src/modules/targets/application/queue-scheduler.ts';
import { executeRemoval } from '../src/modules/targets/application/removal.ts';
import { resolveSharedChat } from '../src/modules/targets/application/shared-chat.ts';
import { joinWorkerSchedule } from '../src/config/telegram.js';

test('optional error properties can be omitted or undefined, malformed retry data is rejected', () => {
  const expired = { code: 'NOT_FOUND', retryable: false };
  assert.ok(isOperationError(expired));
  assert.ok(isOperationError({ ...expired, retryAfterSeconds: undefined }));
  assert.ok(isOperationError({ code: 'UNAVAILABLE', retryable: undefined }));
  for (const retryAfterSeconds of ['10', null, NaN, Infinity]) {
    assert.equal(isOperationError({ ...expired, retryAfterSeconds }), false);
  }
  assert.equal(isOperationError({ ...expired, retryable: 'false' }), false);
});

const sessions = [{ accountName: 'first', userId: '1' }, { accountName: 'second', userId: '2' }];

test('alternate overdue approval checks and admissions even if a check fails', async () => {
  const turns = [];
  const run = createTargetQueue({
    connectedSessions: () => sessions,
    processRemoval: async () => false,
    reconcileShared: async () => false,
    async reserve(approval) {
      turns.push(approval);
      return { id: '42', accountName: 'first', previousAccount: approval ? 'first' : null, readOnly: approval };
    },
    async join(work) {
      if (work.readOnly) throw Object.assign(Error(), { code: 'UNAVAILABLE' });
    },
  });
  for (let i = 0; i < 4; i++) await run();
  assert.deepEqual(turns, [true, false, true, false]);
});

test('leaving a shared chat requires a live membership and unchanged identities on both sides', async () => {
  const job = { chatId: '-21', pair: sessions };
  for (const changed of ['first', 'second', null]) {
    const events = [];
    const accounts = {
      first: {
        userId: '1',
        async hasMembership(chatId) {
          events.push(['verify', chatId]);
          if (changed) accounts[changed].userId = '3';
          return true;
        },
      },
      second: {
        userId: '2',
        async leaveGroup(chatId, confirm) {
          if (!await confirm()) return 'retained';
          events.push(['leave', chatId]);
          return 'left';
        },
      },
    };
    const work = resolveSharedChat(job, {
      async transfer(from, to) { events.push(['transfer', from.userId, to.userId]); },
      async forget(member) { events.push(['forget', member.userId]); },
    }, name => accounts[name]);
    if (changed) {
      await assert.rejects(work, { code: 'ABORTED' });
      assert.deepEqual(events, [['verify', '-21']]);
    } else {
      await work;
      assert.deepEqual(events, [['verify', '-21'], ['transfer', '2', '1'], ['leave', '-21'], ['forget', '2']]);
    }
  }
});

test('retrying removals cannot starve work on another account', async () => {
  let now = 0;
  const due = Array(7).fill(now);
  const events = [];
  const processNext = createTargetQueue({
    connectedSessions: () => sessions,
    async processRemoval() {
      const index = due.findIndex(deadline => deadline <= now);
      if (index < 0) return false;
      events.push('remove');
      await executeRemoval({ account: 'first', telegram_user_id: '1', chat_id: '-' + (index + 1) },
        { reschedule: async ({ delay }) => { due[index] = now + delay * 1000; } },
        () => ({ userId: '1', async leaveGroup() { throw Object.assign(new Error(), { code: 'UNAVAILABLE' }); } }));
      return true;
    },
    reconcileShared: async () => false,
    reserve: async () => ({ id: '42', accountName: 'second', readOnly: true }),
    join: async work => events.push(work.accountName),
  });
  for (let tick = 0; tick < 60; tick++) {
    assert.equal(await processNext(), true);
    now += joinWorkerSchedule.dispatchGapMs;
  }
  assert.deepEqual(events, Array(30).fill(['remove', 'second']).flat());
});

test('each busy queue gets one turn even when the previous operation failed', async () => {
  const events = [];
  const error = new Error('lookup failed');
  const processNext = createTargetQueue({
    connectedSessions: () => sessions,
    async processRemoval() { events.push('remove'); throw error; },
    async reconcileShared() { events.push('shared'); return true; },
    async onMembershipsChanged() { events.push('published'); },
    reserve: async () => ({ id: '42', accountName: 'second' }),
    join: async () => events.push('join'),
  });
  await assert.rejects(processNext(), error);
  assert.equal(await processNext(), true);
  assert.equal(await processNext(), true);
  assert.deepEqual(events, ['remove', 'shared', 'published', 'join']);
});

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
