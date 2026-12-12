import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { checkDatabase, createHealthServer } from '../src/http/health.js';
import { databaseTimeouts } from '../src/config/database.js';
import { healthEndpoint } from '../src/contracts/transport.js';

function connection(query) {
  const released = [];
  return Object.assign(new EventEmitter(), { query, released, release(discard) { released.push(Boolean(discard)); } });
}

test('health returns 503 before the client deadline and releases a late checkout without querying it', async t => {
  assert.ok(databaseTimeouts.healthMs < healthEndpoint.timeoutMs);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deferred = Promise.withResolvers();
  const pending = checkDatabase({ connect: () => deferred.promise });
  t.mock.timers.tick(databaseTimeouts.healthMs);
  assert.equal(await pending, false);
  const db = connection(assert.fail);
  deferred.resolve(db);
  await setImmediate();
  assert.deepEqual(db.released, [false]);
});

test('checkout and query share a deadline, a stalled connection is discarded only once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const checkout = Promise.withResolvers();
  const query = Promise.withResolvers();
  const db = connection(() => query.promise);
  const pending = checkDatabase({ connect: () => checkout.promise });
  t.mock.timers.tick(databaseTimeouts.healthMs - 1);
  checkout.resolve(db);
  await setImmediate();
  t.mock.timers.tick(1);
  assert.equal(await pending, false);
  query.reject(new Error('closed'));
  await setImmediate();
  assert.deepEqual(db.released, [true]);
  assert.equal(db.listenerCount('error'), 0);
});

test('health reports database status, rejects other paths and handles a lost connection', async t => {
  let db = connection(async () => {});
  const server = createHealthServer({ connect: async () => db });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/other')).status, 404);
  const healthy = await fetch(base + '/health');
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { status: 'ok' });
  assert.deepEqual(db.released, [false]);
  db = connection(async () => { db.emit('error', new Error('connection lost')); });
  const failed = await fetch(base + '/health');
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { status: 'database_unavailable' });
  assert.deepEqual(db.released, [true]);
});
