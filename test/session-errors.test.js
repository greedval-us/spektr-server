import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { removeSessionData } from '../src/modules/sessions/infrastructure/postgres/remove-session.js';
import { createSessionErrorReader } from '../src/modules/sessions/infrastructure/postgres/session-errors.js';

test('rejects invalid journal scope and cursor before reading the database', async () => {
  const list = createSessionErrorReader({}, { listNames: async () => ['work'], onlineId: () => undefined });
  for (const params of [{}, { accountName: '../bad' }, { accountName: 'work', beforeId: '9223372036854775808' },
    { accountName: 'work', limit: 101 }]) {
    await assert.rejects(list(params), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(list({ accountName: 'missing' }), { code: 'NOT_FOUND' });
});

test('pages session errors by trusted identity, hides raw fields and preserves the journal across deletion', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
}, async () => {
  const schema = 'spektr_journal_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.href);
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  try {
    await migrate(pool);
    const at = '2026-12-01T12:00:00.000Z';
    const rpc = { method: 'channels.JoinChannel', reason: 'FLOOD_WAIT', rpcCode: 420, retryAfterSeconds: 60 };
    async function log(event, account, context) {
      const { rows: [row] } = await pool.query(`
        INSERT INTO server_logs (level, event, account, message, context, created_at)
        VALUES ('error', $1, $2, 'private-secret', $3, $4) RETURNING id`, [event, account, JSON.stringify(context), at]);
      return row.id;
    }
    await pool.query("INSERT INTO telegram_accounts (account,telegram_user_id) VALUES ('work', 112), ('other', 113)");
    const first = await log('telegram.login', 'work', { reason: 'PHONE_CODE_INVALID' });
    const legacy = await log('telegram.rpc', null, { ...rpc, userId: '112', request: 'private-secret' });
    const latest = await log('telegram.rpc', 'work', { ...rpc, userId: '112', retryAt: '2026-12-01T12:05:00.000Z' });
    await log('telegram.rpc', 'work', { ...rpc, userId: '114' });
    await log('telegram.rpc', 'other', { ...rpc, userId: '112' });
    await log('telegram.rpc', null, { ...rpc, userId: '113' });
    await log('telegram.login', null, { reason: 'PHONE_CODE_EXPIRED' });
    await log('unrelated.error', 'work', { ...rpc, userId: '112' });
    let live;
    const list = createSessionErrorReader(pool, { listNames: async () => ['work'], onlineId: () => live });
    const page = await list({ accountName: 'work', limit: 2, userId: '113' });
    assert.deepEqual(page, { entries: [
      { id: latest, occurredAt: at, operation: 'rpc', method: rpc.method, reason: 'FLOOD_WAIT',
        rpcCode: 420, retryAt: '2026-12-01T12:05:00.000Z' },
      { id: legacy, occurredAt: at, operation: 'rpc', method: rpc.method, reason: 'FLOOD_WAIT',
        rpcCode: 420, retryAt: '2026-12-01T12:01:00.000Z' },
    ], nextBeforeId: legacy });
    const malformed = await log('telegram.connect', 'work', { reason: 'PRIVATE_SECRET', method: 'auth.PRIVATE_SECRET',
      retryAfterSeconds: 'NaN', retryAt: 'private-secret', rpcCode: 'private-secret' });
    assert.deepEqual((await list({ accountName: 'work', limit: 1 })).entries, [
      { id: malformed, occurredAt: at, operation: 'connect', method: '', reason: 'RPC_ERROR', retryAt: '' },
    ]);
    const next = await list({ accountName: 'work', beforeId: page.nextBeforeId });
    assert.deepEqual(next.entries.map(entry => entry.id), [first]);
    assert.equal(next.nextBeforeId, '');
    live = '114';
    await assert.rejects(list({ accountName: 'work', beforeId: page.nextBeforeId }), { code: 'ABORTED' });
    const different = await list({ accountName: 'work' });
    assert.equal(different.entries.some(entry => entry.id === latest || entry.id === legacy), false);
    await removeSessionData(pool, 'work', []);
    assert.deepEqual((await pool.query('SELECT account FROM server_logs WHERE id = $1', [first])).rows, [{ account: null }]);
    const reused = await list({ accountName: 'work' });
    assert.equal(reused.entries.some(entry => [first, malformed, latest, legacy].includes(entry.id)), false);
  } finally {
    await pool.end();
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
});
