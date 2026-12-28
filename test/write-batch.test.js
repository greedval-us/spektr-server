import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { WriteBatch } from '../src/modules/matches/infrastructure/postgres/write-batch.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { WriteLoad } from '../src/modules/matches/application/write-load.ts';

test('pressure includes the active batch and resumes only below both low watermarks', async () => {
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
  const load = new WriteLoad({ rows: 4, bytes: 10 });
  const batch = new WriteBatch({ rows: 1 }, ([i]) => gates[i].promise, load);
  const writes = [1, 2, 6, 1].map((bytes, i) => batch.add(i, { bytes }));
  await turn();
  assert.equal(load.paused, true);
  assert.equal(load.snapshot().pendingRows, 4);
  assert.equal(load.snapshot().pendingBytes, 10);
  let resumed = false;
  const waiting = load.wait().then(() => { resumed = true; });
  gates[0].resolve();
  gates[1].resolve();
  await turn();
  assert.equal(resumed, false);
  gates[2].resolve();
  await waiting;
  assert.equal(load.paused, false);
  assert.equal(load.snapshot().pendingRows, 1);
  gates[3].resolve();
  await Promise.all(writes);
  assert.equal(load.snapshot().pendingBytes, 0);
  assert.equal(load.snapshot().committedRows, 4);
  assert.equal(load.snapshot().pauses, 1);
});

test('a large failed row releases pressure and split retries count each result once', async () => {
  const load = new WriteLoad({ rows: 20, bytes: 10 });
  const batch = new WriteBatch({ rows: 4 }, async rows => {
    if (rows.includes(2)) throw Object.assign(Error(), { code: '23514' });
  }, load);
  const work = Promise.allSettled([batch.add(1), batch.add(2, { bytes: 11 })]);
  assert.equal(load.paused, true);
  await work;
  const stats = load.snapshot();
  assert.equal(stats.paused, false);
  assert.equal(stats.committedRows, 1);
  assert.equal(stats.failedRows, 1);
  assert.equal(stats.pendingRows, 0);
  assert.equal(stats.batches, 2);
});

test('a single writer waits for commit and splits batches on size, bytes and repeated capture keys', async () => {
  const gate = Promise.withResolvers();
  const writes = [], completed = [];
  const batch = new WriteBatch({ rows: 3, bytes: 10 }, async rows => {
    writes.push(rows);
    await gate.promise;
  });
  const add = (id, bytes = 1) => batch.add(id, { key: id, bytes }).then(() => completed.push(id));
  const work = [add('a'), add('b'), add('a'), add('c', 9), add('d', 20), add('e'), add('f'), add('g'), add('h')];
  await turn();
  assert.deepEqual(writes, [['a', 'b']]);
  assert.deepEqual(completed, []);
  gate.resolve();
  await Promise.all(work);
  assert.deepEqual(writes, [['a', 'b'], ['a', 'c'], ['d'], ['e', 'f', 'g'], ['h']]);
  assert.deepEqual(completed, [...'abacdefgh']);
});

test('a failed connection rejects the entire batch once and later writes can proceed', async () => {
  const error = Object.assign(Error('lost connection'), { code: '08006' });
  const writes = [];
  const batch = new WriteBatch({ rows: 32 }, async rows => {
    writes.push(rows);
    if (writes.length === 1) throw error;
  });
  const results = await Promise.allSettled([batch.add(1), batch.add(2)]);
  assert.deepEqual(results.map(row => row.reason), [error, error]);
  await batch.add(3);
  assert.deepEqual(writes, [[1, 2], [3]]);
});

test('deferred writes coalesce edits while queued but keep an edit received during the insert', async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const load = new WriteLoad({ rows: 2 });
  const queue = new DeferredReplies({ async query(sql, params) {
    calls.push(params);
    await gate.promise;
  } }, load);
  const enqueue = editPts => queue.enqueue('5', { chatId: '-10', messageId: 9, edited: true, editPts });
  const pending = Array.from({ length: 500 }, (_, i) => enqueue(500 - i));
  assert.equal(load.snapshot().pendingRows, 1);
  await turn();
  pending.push(enqueue(501));
  assert.equal(load.paused, true);
  await turn();
  assert.equal(calls.length, 1);
  gate.resolve();
  await Promise.all(pending);
  assert.equal(load.snapshot().committedRows, 2);
  assert.equal(load.paused, false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [['5'], ['-10'], [9], [true], [500], [undefined], [undefined]]);
  assert.deepEqual(calls[1], [['5'], ['-10'], [9], [true], [501], [undefined], [undefined]]);
});

test('the buffered marker keeps reply coordinates and sequence from the same update', async () => {
  const calls = [];
  const queue = new DeferredReplies({async query(sql, params) { calls.push(params); }});
  const item = { chatId: '-10', messageId: 9, parentId: 6, rootId: 3 };
  await Promise.all([
    queue.enqueue('5',item),
    queue.enqueue('5',{...item, edited:true, editPts:55, parentId:7, rootId:4}),
    queue.enqueue('5',{...item, edited:true, editPts:54}),
  ]);
  assert.deepEqual(calls,[[['5'],['-10'],[9],[true],[55],[7],[4]]]);
});
