import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createCleanupStore } from '../src/modules/sessions/infrastructure/postgres/cleanup.js';
import { createPool, migrate } from '../src/db/index.js';
import { setSessionParticipation } from '../src/modules/sessions/infrastructure/postgres/participation.js';
import { createCleanupService } from '../src/modules/sessions/application/cleanup.js';

test('PostgreSQL locks the account, pauses and reconciles assignments, persists progress and recovers interrupted work', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the cleanup storage test',
}, async () => {
  const schema = 'spektr_cleanup_test_' + randomUUID().replaceAll('-', '');
  const admin = createPool(process.env.TEST_DATABASE_URL);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  let lease;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(pool);
    const name = 'sample';
    const monitor = { connectedSessions: () => [{ accountName: name, userId: '17' }] };
    const participate = enabled => setSessionParticipation(pool, monitor, { accountName: name, expectedUserId: '17', enabled });
    await participate(true);
    await pool.query(`INSERT INTO telegram_join_targets (account,target_kind,target_value,chat_id,status) VALUES
      ('sample','username','alpha',-22,'joined'),('sample','username','beta',null,'assigned'),
      ('sample','username','gamma',null,'awaiting_approval')`);
    const store = createCleanupStore(pool);
    const id = randomUUID();
    lease = await store.begin(name, '17', id, [{ peerId: '-22', kind: 'group' }, { peerId: '13', kind: 'private' }]);
    await assert.rejects(participate(true), { code: 'FAILED_PRECONDITION', participationReason: 'cleanup_running' });
    await store.recover();
    assert.equal((await store.status(name, id)).status, 'running');
    assert.equal((await pool.query('SELECT accepts_joins FROM telegram_accounts')).rows[0].accepts_joins, false);
    await lease.record('-22', 'left');
    await lease.record('13', 'removed');
    await lease.finish({ live: [], incomplete: false, retryAfterSeconds: 600 });
    await lease.release();
    lease = null;
    const persisted = await store.status(name, id);
    assert.equal(persisted.status, 'partial');
    assert.equal(persisted.removed, 2);
    assert.equal(persisted.verified, true);
    assert.equal(persisted.remainingDialogs, 0);
    assert.equal(persisted.unresolvedRequests, 1);
    assert.equal((await participate(true)).acceptsJoins, true);
    assert.equal((await pool.query(`SELECT a.join_blocked_until = c.retry_at AND c.retry_at > now() AS honored
      FROM telegram_accounts a JOIN telegram_cleanup_runs c USING (account) WHERE c.confirmation_id = $1`, [id])).rows[0].honored, true);
    assert.deepEqual((await pool.query('SELECT status FROM telegram_join_targets ORDER BY id')).rows.map(r => r.status),
      ['left','pending','awaiting_approval']);
    // Restart or retry after losing the response never replays Telegram operations.
    const afterRestart = createCleanupService({ store, monitor: {} });
    const repeated = await afterRestart.start({ accountName: name, previewId: id });
    assert.ok(repeated.retryAfterSeconds > 0);
    assert.deepEqual({ ...repeated, retryAfterSeconds: persisted.retryAfterSeconds }, persisted);
    assert.equal((await afterRestart.status({ accountName: 'another', jobId: id })).status, 'idle');
    // Only a verified successful cleanup can archive an outstanding check.
    await pool.query(`INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id)
      VALUES (17,-22,123)`);
    const { DeferredReplies } = await import('../src/modules/matches/infrastructure/postgres/deferred-replies.ts');
    const replies = new DeferredReplies(pool);
    const [inFlight] = await replies.due('17');
    const leave = async live => {
      lease = await store.begin(name, '17', randomUUID(), [{peerId:'-22',kind:'group'}]);
      await lease.record('-22','left');
      await lease.finish({live});
      await lease.release();
      lease = null;
    };
    await pool.query("UPDATE telegram_join_targets SET status='left', chat_id=-23 WHERE status='awaiting_approval'");
    await leave(null);
    assert.deepEqual(await replies.due('17'),[inFlight]);
    await leave([]);
    await replies.settle('17',inFlight,true);
    assert.deepEqual(await replies.due('17'),[]);
    assert.equal((await pool.query('SELECT revision FROM telegram_deferred_replies')).rows[0].revision,inFlight.revision);
    const interrupted = randomUUID();
    lease = await store.begin(name, '17', interrupted, []);
    await lease.release();
    lease = null;
    await store.recover();
    const orphan = await store.status(name, interrupted);
    assert.equal(orphan.status, 'partial');
    assert.equal(orphan.verified, false);
  } finally {
    await lease?.release();
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});
