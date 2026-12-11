import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createMonitoringRefresh } from '../src/runtime/monitoring-refresh.js';

test('a failed refresh cannot overlap a pending policy reload, and stop drains the current cycle', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const gate = Promise.withResolvers();
  let startup = true;
  const rules = t.mock.fn(async () => {
    if (!startup) throw new Error('unavailable');
  });
  const policies = t.mock.fn(() => startup ? Promise.resolve() : gate.promise);
  const warn = t.mock.method(console, 'warn', () => {});
  const refresh = createMonitoringRefresh(rules, policies, 10);
  await refresh.start();
  startup = false;
  t.mock.timers.tick(10);
  await flush();
  t.mock.timers.tick(20);
  assert.equal(rules.mock.callCount(), 2);
  assert.equal(policies.mock.callCount(), 2);
  let stopped = false;
  const draining = refresh.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false);
  gate.resolve();
  await draining;
  t.mock.timers.tick(10);
  assert.equal(stopped, true);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(policies.mock.callCount(), 2);
});
