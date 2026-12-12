import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TelegramClient } from 'teleproto';
import { FloodWaitError } from 'teleproto/errors';
import { createPool, migrate } from '../src/db/index.js';
import { createGuardedLogin } from '../src/modules/sessions/infrastructure/telegram/login-guard.js';

test('concurrent logins share a phone lease and subsequent processes respect the recorded Telegram wait', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run with PostgreSQL',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-login-test-'));
  const schema = 'spektr_login_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.href);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); await rm(directory, { recursive: true, force: true }); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const options = { apiId: 1, apiHash: 'a'.repeat(32), phoneNumber: '+15550100123' };
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const start = t.mock.method(TelegramClient.prototype, 'start', async params => {
    entered.resolve();
    await response.promise;
    await params.onError(new FloodWaitError({ capture: '125' }));
    throw new Error('AUTH_USER_CANCEL');
  });
  t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  const recordError = t.mock.fn();
  const newLogin = () => createGuardedLogin(pool, { directory, recordError });
  const first = newLogin()(options);
  await entered.promise;
  try {
    await assert.rejects(newLogin()({ ...options, phoneNumber: ' +1 (555) 010-0123 ' }), { code: 'ABORTED' });
  } finally { response.resolve(); }
  await assert.rejects(first, { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 125 });
  await assert.rejects(newLogin()(options), err => err.code === 'RESOURCE_EXHAUSTED' && err.retryAfterSeconds <= 125 && err.retryAfterSeconds > 120);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(recordError.mock.callCount(), 1);
  const { rows: [row] } = await pool.query('SELECT * FROM telegram_login_guards');
  assert.equal(recordError.mock.calls[0].arguments[0].retryAt, row.next_at.toISOString());
  assert.equal(row.phone_key.length, 32);
  assert.doesNotMatch(JSON.stringify(row), /15550100123/);
  await pool.query("UPDATE telegram_login_guards SET next_at = clock_timestamp() - interval '1 second'");
  await assert.rejects(newLogin()(options), { retryAfterSeconds: 125 });
  assert.equal(start.mock.callCount(), 2);

  // Simulate a database outage between receiving a wait and saving its deadline.
  await pool.query("UPDATE telegram_login_guards SET next_at = clock_timestamp() - interval '1 second'");
  await pool.query(`CREATE FUNCTION fail_wait() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'simulated wait storage failure'; END $$;
    CREATE TRIGGER fail_wait BEFORE UPDATE ON telegram_login_guards FOR EACH ROW
      WHEN (NEW.attempt_id IS NULL) EXECUTE FUNCTION fail_wait()`);
  await assert.rejects(newLogin()(options), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 125 });
  assert.equal(start.mock.callCount(), 3);
  const backup = (await readdir(directory)).find(file => file.startsWith('.login-wait-'));
  const backupDeadline = Number(await readFile(join(directory, backup), 'utf8'));
  assert.equal(recordError.mock.calls[2].arguments[0].retryAt, new Date(backupDeadline).toISOString());
  await pool.query('DROP TRIGGER fail_wait ON telegram_login_guards');
  await pool.query("UPDATE telegram_login_guards SET next_at = clock_timestamp() - interval '1 second'");
  await assert.rejects(newLogin()(options), err => err.code === 'RESOURCE_EXHAUSTED' && err.retryAfterSeconds > 120);
  assert.equal(start.mock.callCount(), 3);
  const persisted = await pool.query(`SELECT attempt_id IS NULL AND next_at > clock_timestamp() + interval '120 seconds'
    AS restored FROM telegram_login_guards`);
  assert.equal(persisted.rows[0].restored, true);
});
