import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config/index.js';
import { restoreAccounts } from '../src/runtime/restore-accounts.js';

test('startup restoration bounds parallel connections and visits each account once', async () => {
  const accounts = ['a', 'b', 'c', 'd', 'e'];
  const seen = [];
  let active = 0;
  let peak = 0;
  await restoreAccounts(accounts, {
    async connect({ accountName }) {
      seen.push(accountName);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
    },
  }, new AbortController().signal, 3);
  assert.equal(peak, 3);
  assert.deepEqual(seen, accounts);
});

test('session scan concurrency and shared chat retry accept only bounded positive integers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { SESSION_DIR: directory, RULES_FILE: join(directory, 'rules.json') };
  await writeFile(env.RULES_FILE, '[]');
  for (const overrides of [{}, { SESSION_SCAN_CONCURRENCY: '', SHARED_CHAT_RETRY_MS: '' }]) {
    const config = await loadConfig({ ...env, ...overrides });
    assert.equal(config.sessionScanConcurrency, 16);
    assert.equal(config.supervision.concurrency, 2);
    assert.equal(config.poolSize, 10);
    assert.equal(config.sharedChatRetryMs, 60_000);
    assert.deepEqual(config.sharedChatIds, []);
    assert.equal(config.retentionDays, 0);
  }
  const tuned = await loadConfig({ ...env, SESSION_RESTORE_CONCURRENCY: '3', PG_POOL_MAX: '12' });
  assert.equal(tuned.supervision.concurrency, 3);
  assert.equal(tuned.poolSize, 12);
  await assert.rejects(loadConfig({ ...env, PG_POOL_MAX: '3' }), /PG_POOL_MAX/);
  for (const value of ['0', '129', '1.5']) {
    await assert.rejects(loadConfig({ ...env, SESSION_RESTORE_CONCURRENCY: value }), /SESSION_RESTORE_CONCURRENCY/);
  }
  const policy = await loadConfig({ ...env, SHARED_CHAT_EXIT_IDS: '-11, -12,-11', WORKSPACE_RETENTION_DAYS: '90' });
  assert.deepEqual(policy.sharedChatIds, ['-11', '-12']);
  assert.equal(policy.retentionDays, 90);
  await assert.rejects(loadConfig({ ...env, SHARED_CHAT_EXIT_IDS: '*' }), /SHARED_CHAT_EXIT_IDS/);
  await assert.rejects(loadConfig({ ...env, WORKSPACE_RETENTION_DAYS: '-1' }), /WORKSPACE_RETENTION_DAYS/);
  for (const [scan, retry] of [[1, 1], [128, 2_147_483_647]]) {
    const config = await loadConfig({ ...env, SESSION_SCAN_CONCURRENCY: String(scan), SHARED_CHAT_RETRY_MS: String(retry) });
    assert.equal(config.sessionScanConcurrency, scan);
    assert.equal(config.sharedChatRetryMs, retry);
  }
  await assert.rejects(loadConfig({ ...env, SESSION_SCAN_CONCURRENCY: '129' }), /SESSION_SCAN_CONCURRENCY.*128/);
  for (const value of ['0', '-1', '2.5', '1e1', ' ', '2147483648']) {
    await assert.rejects(loadConfig({ ...env, SESSION_SCAN_CONCURRENCY: value }), /SESSION_SCAN_CONCURRENCY/);
    await assert.rejects(loadConfig({ ...env, SHARED_CHAT_RETRY_MS: value }), /SHARED_CHAT_RETRY_MS/);
  }
});

test('a fresh checkout uses example rules until a local rules file is created', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'spektr-config-'));
  const original = process.cwd();
  t.after(async () => {
    process.chdir(original);
    await rm(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  await mkdir('config');
  await writeFile('config/rules.example.json', '[]');
  const message = { text: 'example' };
  assert.deepEqual((await loadConfig({})).matchRules(message), []);
  const defaults = await loadConfig({});
  assert.equal(defaults.joinInterval, 4500);
  assert.equal(defaults.refreshInterval, 30000);
  const config = await loadConfig({ JOIN_ATTEMPT_INTERVAL_SECONDS: '5400', RULE_REFRESH_INTERVAL_MS: '45000' });
  assert.equal(config.joinInterval, 5400);
  assert.equal(config.refreshInterval, 45000);
  for (const value of ['0', '-1', '2.5', '1e4', '2147483648']) {
    await assert.rejects(loadConfig({ RULE_REFRESH_INTERVAL_MS: value }), /RULE_REFRESH_INTERVAL_MS/);
    await assert.rejects(loadConfig({ JOIN_ATTEMPT_INTERVAL_SECONDS: value }), /JOIN_ATTEMPT_INTERVAL_SECONDS/);
  }

  const rules = [{ kind: 'phrase', value: 'example', priority: 1 }];
  await writeFile('config/rules.json', JSON.stringify(rules));
  assert.deepEqual((await loadConfig({})).matchRules(message), [{ ...rules[0], matchedText: 'example' }]);
  await writeFile('config/rules.json', 'invalid');
  await assert.rejects(loadConfig({}), /rules\.json/);
  await assert.rejects(loadConfig({ RULES_FILE: 'missing.json' }), { code: 'ENOENT' });
});
