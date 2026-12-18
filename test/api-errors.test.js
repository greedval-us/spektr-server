import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Api, TelegramClient } from 'teleproto';
import { FloodWaitError, RPCMessageToError } from 'teleproto/errors';
import { createPool, migrate } from '../src/db/index.js';
import { createTelegramMonitor } from '../src/telegram/client.js';
import { createTelegramErrorRecorder } from '../src/modules/sessions/infrastructure/postgres/telegram-errors.js';

const request = new Api.messages.ImportChatInvite({ hash: 'private-invite' });
const flood = () => RPCMessageToError({ errorCode: 420, errorMessage: 'FLOOD_WAIT_159' }, request);
const session = '1' + Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 3)]).toString('base64');

test('records one actual failed Telegram request, preserves the account wait and skips locally blocked calls', async t => {
  let sends = 0;
  const records = [];
  const now = Date.parse('2026-12-02T12:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const stored = { retryAt: '2026-12-02T12:03:00.000Z', remainingMs: 175_000 };
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { value: true });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 123n }));
  t.mock.method(TelegramClient.prototype, 'invoke', async () => { sends++; throw flood(); });
  const monitor = createTelegramMonitor({ apiId: 12, apiHash: 'b'.repeat(32), onMessage() {}, shouldRead: () => false,
    requestSchedule: { globalGapMs: 0, accountGapMs: 0 }, unreadWaits: { remaining: async () => 0, postpone: async () => stored },
    recordError: async event => records.push(event) });
  t.after(() => monitor.stop());
  await monitor.connect({ name: 'work', session });
  const inspect = () => monitor.targetAccount('work').inspect({ kind: 'invite_hash', value: 'private-invite' });
  await assert.rejects(inspect(), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 159 });
  await assert.rejects(inspect(), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 175 });
  assert.equal(monitor.healthFor('work').summary(true).rpcActivity.recovering, true);
  assert.equal(sends, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].operation, 'rpc');
  assert.equal(records[0].method, 'messages.CheckChatInvite');
  assert.equal(records[0].userId, '123');
  assert.equal(records[0].accountName, 'work');
  assert.equal(records[0].retryAt, stored.retryAt);
  assert.equal(records[0].error.errorMessage, 'FLOOD_WAIT_159');
});

test('a failed handshake reaches the error recorder before being sanitized for the client', async t => {
  const records = [];
  t.mock.method(TelegramClient.prototype, 'connect', async () => {
    throw RPCMessageToError({ errorCode: 406, errorMessage: 'AUTH_KEY_DUPLICATED' }, request);
  });
  const monitor = createTelegramMonitor({ apiId: 12, apiHash: 'b'.repeat(32), onMessage() {},
    recordError: async event => records.push(event) });
  t.after(() => monitor.stop());
  await assert.rejects(monitor.connect({ name: 'work', session }), { code: 'FAILED_PRECONDITION' });
  assert.equal(records.length, 1);
  assert.equal(records[0].operation, 'connect');
  assert.equal(records[0].accountName, 'work');
  assert.equal(records[0].error.errorMessage, 'AUTH_KEY_DUPLICATED');
});

test('preserves an authorization revocation arriving during identity verification', async t => {
  const causes = [];
  const revoked = RPCMessageToError({ errorCode: 401, errorMessage: 'SESSION_REVOKED' }, request);
  t.mock.method(TelegramClient.prototype, 'connect', async () => {});
  t.mock.method(TelegramClient.prototype, 'getMe', async function () {
    this.updates._suspendAuthorization(revoked);
    return new Api.User({ id: 123n });
  });
  const monitor = createTelegramMonitor({ apiId: 12, apiHash: 'b'.repeat(32), onMessage() {},
    recordError: async event => causes.push(event) });
  t.after(() => monitor.stop());
  await assert.rejects(monitor.connect({ name: 'work', session }), { code: 'FAILED_PRECONDITION' });
  assert.deepEqual(causes, [{ operation: 'connect', accountName: 'work', error: revoked }]);
});

test('preserves the type of parameterized Telegram errors without storing arbitrary suffixes', async () => {
  const contexts = [];
  const record = createTelegramErrorRecorder({ query: async (_, params) => contexts.push(JSON.parse(params[3])) });
  for (const [errorMessage, errorCode] of [['PHONE_MIGRATE_4', 303], ['FLOOD_PREMIUM_WAIT_72', 420]]) {
    await record({ operation: 'rpc', error: RPCMessageToError({ errorCode, errorMessage }, request) });
  }
  await record({ operation: 'login', error: new FloodWaitError({ capture: '83' }) });
  assert.deepEqual(contexts.map(context => [context.reason, context.retryAfterSeconds]), [
    ['PHONE_MIGRATE_X', undefined], ['FLOOD_PREMIUM_WAIT', 72], ['FLOOD_WAIT', 83],
  ]);
});

test('the error recorder accepts only known diagnostic fields and survives an unavailable database', async t => {
  const queries = [];
  const record = createTelegramErrorRecorder({ query: async (sql, params) => queries.push(params) });
  const retryAt = '2026-12-10T10:20:00.000Z';
  await record({ operation: 'rpc', accountName: 'work', method: request.className, userId: '123', error: flood(), retryAt });
  await record({ operation: 'login', accountName: '+79999999999', retryAt: 'private-deadline', method: 'auth.PRIVATE_TOKEN', error: Object.assign(new Error('phone +79999999999'), {
    code: 400, errorMessage: 'PRIVATE_TOKEN', apiHash: 'private-secret', request,
  }) });
  await record({ operation: 'rpc', method: request.className,
    error: RPCMessageToError({ errorCode: 400, errorMessage: 'INVITE_REQUEST_SENT' }, request) });
  assert.equal(queries.length, 2);
  assert.equal(queries[0][4], 'work');
  assert.equal(JSON.parse(queries[0][3]).retryAt, retryAt);
  const serialized = JSON.stringify(queries);
  assert.match(serialized, /FLOOD_WAIT/);
  assert.match(serialized, /159/);
  assert.match(serialized, /RPC_ERROR/);
  assert.doesNotMatch(serialized, /PRIVATE_TOKEN|private-|79999999999|stack/);
  const warn = t.mock.method(console, 'warn', () => {});
  const unavailable = createTelegramErrorRecorder({ query: async () => { throw new Error('private-database'); } });
  await unavailable({ operation: 'updates', error: new Error('private-error') });
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /private-/);
});

test('writes the timestamp, canonical error and verified identity into server_logs', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
}, async t => {
  const schema = 'spektr_log_' + randomUUID().replaceAll('-', '');
  const admin = createPool(process.env.TEST_DATABASE_URL);
  t.after(() => admin.end());
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  try {
    await migrate(pool);
    await createTelegramErrorRecorder(pool)({ operation: 'rpc', method: request.className, userId: '123', error: flood() });
    const { rows } = await pool.query('SELECT * FROM server_logs');
    assert.equal(rows.length, 1);
    assert.ok(rows[0].created_at instanceof Date);
    assert.equal(rows[0].event, 'telegram.rpc');
    assert.equal(rows[0].context.reason, 'FLOOD_WAIT');
    assert.equal(rows[0].context.retryAfterSeconds, 159);
    assert.equal(rows[0].context.userId, '123');
    assert.equal(rows[0].context.method, 'messages.ImportChatInvite');
    assert.doesNotMatch(JSON.stringify(rows), /private-invite/);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  }
});

test('connection diagnostics classify SDK timeouts without endpoint data', async () => {
  const contexts = [];
  const record = createTelegramErrorRecorder({ query: async (_, params) => contexts.push(JSON.parse(params[3])) });
  await record({ operation: 'connect', stage: 'transport', error: Error('Connection to private.example timed out after 10s') });
  await record({ operation: 'connect', stage: 'identity', error: Object.assign(Error(), { cause: { code: 'ECONNRESET' } }) });
  assert.deepEqual(contexts, [{ reason: 'TIMEOUT', stage: 'transport' }, { reason: 'ECONNRESET', stage: 'identity' }]);
});
