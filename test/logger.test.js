import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, logEvents } from '../src/shared/logger.ts';

function capture() {
  const output = [];
  const collect = level => (...args) => output.push([level, ...args]);
  const log = createLogger({ warn: collect('warn'), error: collect('error'), info: collect('info') });
  return { log, output };
}

test('server events carry their own severity and only allow validated account and connection code fields', () => {
  const { log, output } = capture();
  const details = {
    accountName: 'reader', code: 'ALREADY_EXISTS', error: new Error('sensitive message'),
    session: 'sensitive-key', url: 'postgres://private', request: { phoneNumber: '+123456789' },
  };
  log('telegram.connected', details);
  log('telegram.skipped', details);
  log('telegram.message.failed', details);
  assert.deepEqual(output.map(([level]) => level), ['info', 'warn', 'error']);
  assert.match(output[1][1], /"reader".*ALREADY_EXISTS.*duplicate/i);
  for (const line of output) {
    assert.equal(line.length, 2);
    assert.doesNotMatch(line[1], /sensitive|private|123456789|postgres:/);
  }
});

test('arbitrary JS callers cannot inject messages, raw errors, multiline names, codes or inherited event keys', () => {
  const { log, output } = capture();
  const unsafe = { toString() { throw new Error('Do not stringify objects'); } };
  log('session.restore.failed', { accountName: 'reader\nsecret', code: 'SECRET_TOKEN' });
  log('telegram.skipped', { accountName: unsafe, code: unsafe });
  log('telegram.skipped', { accountName: 'reader', code: new Error('secret') });
  log('telegram.skipped', { accountName: 'reader', code: 'constructor' });
  log('database.idle.lost', new Error('secret'));
  for (const key of ['toString', '__proto__', 'secret', unsafe]) log(key);
  assert.equal(output.length, 5);
  for (const [, line] of output) assert.doesNotMatch(line, /secret|constructor|\r|\n/i);
  assert.match(output[0][1], /UNAVAILABLE/);
});

test('all registered event names produce a single tagged console entry', () => {
  const { log, output } = capture();
  const context = { accountName: 'reader', code: 'UNAVAILABLE' };
  for (const event of logEvents) log(event, context);
  assert.equal(output.length, logEvents.length);
  for (const [index, event] of logEvents.entries()) {
    const [, line] = output[index];
    assert.equal(line.startsWith('[' + event + '] '), true);
    assert.doesNotMatch(line, /\{(account|code)\}/);
  }
});

test('unread diagnostics reject untrusted text, arbitrary keys, stacks and malformed timestamps', () => {
  const { log, output } = capture();
  log('telegram.unread.scan.failed', { accountName: 'invalid\nsecret', stage: 'secret', code: 'secret',
    method: 'messages.GetDialogs\nsecret', scanId: 'secret', attempt: 'secret', completedChats: 'secret',
    retryAt: Number.MAX_SAFE_INTEGER, stack: 'secret', message: 'secret' });
  assert.equal(output.length, 1);
  assert.doesNotMatch(output[0][1], /secret|\r|\n/);
});
