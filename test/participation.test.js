import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { listSessionInfo, setSessionParticipation } from '../src/modules/sessions/infrastructure/postgres/participation.js';

test('a stale participation change cannot apply to another account under the same name', async () => {
  const monitor = { connectedSessions: () => [{ accountName: 'reader', userId: '41' }] };
  for (const enabled of [true, false]) {
    const input = { accountName: 'reader', enabled };
    await assert.rejects(setSessionParticipation(null, monitor, input), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(setSessionParticipation(null, monitor, { ...input, expectedUserId: '40' }), { code: 'ABORTED' });
  }
});

test('participation defaults to active for a new connected identity, survives reconnect and cannot transfer to a different identity', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the participation test',
}, async () => {
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const admin = createPool(process.env.TEST_DATABASE_URL);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  const session = { accountName: 'reader', userId: '40' };
  const monitor = { connectedSessions: () => [session] };
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(pool);
    const list = () => listSessionInfo(pool, ['reader'], monitor.connectedSessions());
    assert.deepEqual(await list(), [{ ...session, connected: true, acceptsJoins: true }]);
    const snapshots = createMembershipStore(pool);
    const chats = Array.from({ length: 126 }, (_, index) => ({
      chatId: String(-1 - index), title: 'Chat ' + index, username: '', kind: index % 2 ? 'channel' : 'group',
    }));
    await snapshots.replace('reader', session.userId, chats);
    await snapshots.replace('empty', '55', []);
    const summaries = await listSessionInfo(pool, ['reader', 'unknown', 'empty'], monitor.connectedSessions());
    assert.deepEqual(summaries.map(s => [s.accountName, s.joinedCount]), [
      ['empty', 0], ['reader', chats.length], ['unknown', undefined],
    ]);
    const resume = { accountName: 'reader', expectedUserId: session.userId, enabled: true };
    const paused = await setSessionParticipation(pool, monitor, { ...resume, enabled: false });
    assert.deepEqual(await list(), [paused]);
    assert.equal(paused.acceptsJoins, false);
    assert.equal(paused.joinedCount, chats.length);
    const [offline] = await listSessionInfo(pool, ['reader'], []);
    assert.equal(offline.connected, false);
    assert.equal(offline.joinedCount, chats.length);
    await assert.rejects(setSessionParticipation(pool, { connectedSessions: () => [] }, resume),
      { code: 'FAILED_PRECONDITION', participationReason: 'session_offline' });
    const worker = await pool.connect();
    try {
      await worker.query("SELECT pg_advisory_lock(hashtextextended(current_schema() || ':spektr-account:reader', 0))");
      await assert.rejects(setSessionParticipation(pool, monitor, resume),
        { code: 'FAILED_PRECONDITION', participationReason: 'session_busy' });
    } finally {
      await worker.query('SELECT pg_advisory_unlock_all()');
      worker.release();
    }
    session.userId = '41';
    await assert.rejects(setSessionParticipation(pool, monitor, resume), { code: 'ABORTED' });
    await assert.rejects(setSessionParticipation(pool, monitor, { ...resume, expectedUserId: session.userId }),
      { code: 'FAILED_PRECONDITION', participationReason: 'identity_conflict' });
    assert.equal((await list())[0].acceptsJoins, false);
    assert.equal(Object.hasOwn((await list())[0], 'joinedCount'), false);
  } finally {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});
