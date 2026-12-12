import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config/index.js';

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
