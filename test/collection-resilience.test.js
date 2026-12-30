import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { BoundaryRegistry } from '../src/modules/matches/domain/boundary-registry.ts';
import { DiscussionRotation } from '../src/modules/matches/domain/discussion-rotation.ts';
import { readUnreadPage } from '../src/modules/matches/infrastructure/telegram/unread-pages.js';
import { SweepReads, SweepTrace } from '../src/modules/matches/infrastructure/telegram/sweep-reads.ts';

function history(ids) {
  const entity = new Api.Channel({ id: 22n, accessHash: 1n, megagroup: true });
  const boundaries = new BoundaryRegistry('reader');
  const requests = [], delivered = [], positions = [];
  const read = top => readUnreadPage({ entity, joinedAt: 100, cursor: 15, top }, {
    snapshot: { startedAt: 100, boundaries }, check() {}, request: run => run(),
    advance: async (_, id, previous) => positions.push([id, previous]),
    processMessage: async m => delivered.push(m.id),
    client: { getMessages: async (_, query) => {
      requests.push(query);
      return query.reverse ? [] : ids.map(id => new Api.Message({ id, date: 100, peerId: utils.getPeer(entity) }));
    } },
  });
  return { read, requests, delivered, positions, boundaries };
}

test('a complete fallback advances only through the frozen head', async () => {
  const h = history([19,18,17,16]);
  await h.read(18);
  assert.deepEqual(h.delivered, [16,17,18]);
  assert.deepEqual(h.positions, [[18,15]]);
  assert.equal(h.boundaries.nextDelay(), undefined);
});

test('a hole preserves the cursor, skips identical held samples and still reads a new head', async () => {
  const h = history([19,18,16]);
  await h.read(18);
  await h.read(18);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.delivered, [16,18]);
  const source = 'history:-10022:0';
  const before = h.boundaries.scope(source, 100, 15).paused;
  await h.read(19);
  assert.equal(h.delivered.at(-1), 19);
  await h.read(19);
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.boundaries.scope(source, 100, 15).paused, { ...before, upper: 19 });
  assert.deepEqual(h.positions, []);
});

test('the first retry checks both history bounds before resampling a distant unchanged head', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const ids = [215, 214];
  const h = history(ids);
  await h.read(215);
  assert.deepEqual(h.delivered, [214,215]);
  now += 300_000;
  await h.read(215);
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[2].maxId, 216);
  assert.equal(h.requests[3].maxId, undefined);
  assert.deepEqual(h.delivered, [214,215]);
  assert.deepEqual(h.positions, []);
  now += 900_000;
  await h.read(215);
  assert.deepEqual(h.delivered, [214,215,214,215]);
  assert.deepEqual(h.positions, []);
  ids.unshift(216);
  await h.read(216);
  assert.equal(h.delivered.at(-1), 216);
});

test('a new complete retry sample can still close a short history gap', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const ids = [18,16];
  const h = history(ids);
  await h.read(18);
  now += 300_000;
  ids.splice(1, 0, 17);
  await h.read(18);
  assert.deepEqual(h.positions, [[18,15]]);
  assert.deepEqual([...new Set(h.delivered)].sort(), [16,17,18]);
});

test('a failed fresh write keeps the same head eligible for another sample', async () => {
  const ids = [18,16];
  const h = history(ids);
  await h.read(18);
  ids.unshift(19);
  const chat = { entity: new Api.Channel({ id: 22n, accessHash: 1n, megagroup: true }), joinedAt: 100, cursor: 15, top: 19 };
  await assert.rejects(readUnreadPage(chat, {
    snapshot: { startedAt: 100, boundaries: h.boundaries }, check() {}, request: run => run(), advance: assert.fail,
    client: { getMessages: async () => [new Api.Message({ id: 19, date: 100, peerId: utils.getPeer(chat.entity) })] },
    processMessage: async () => { throw Error('write'); },
  }), { code: 'UNAVAILABLE' });
  await h.read(19);
  assert.equal(h.delivered.at(-1), 19);
});

test('oldest timed discussion receives a turn under simultaneous updates and recovery', () => {
  const ids = Array.from({ length: 20 }, (_, i) => String(-1-i));
  const rotation = new DiscussionRotation(ids, null, 16, new Set(), new Set(ids.slice(0, 8)),
    { waiting: () => ids.slice(8,12) }, 4, ['-20']);
  assert.ok(rotation.urgent.has('-20'));
  assert.equal(rotation.selected.length, 16);
  assert.equal(new Set(rotation.selected).size, 16);
});

test('three priority slots can accommodate a push, a recovery and a quiet channel', () => {
  const ids = Array.from({ length: 20 }, (_, i) => String(-1-i));
  const rotation = new DiscussionRotation(ids, null, 6, new Set(), new Set(['-17', '-18']),
    { waiting: () => ['-19'] }, 4, ['-20']);
  assert.deepEqual(rotation.selected.slice(0, 3), ['-17', '-20', '-19']);
  assert.deepEqual(rotation.selected.slice(3), ['-1', '-2', '-3']);
});

test('a read retries a server RPC failure or SDK timeout once, never a denial or flood wait', async () => {
  for (const [failure, expected] of [[{ errorMessage: 'RPC_ERROR', code: 500 }, 2], [Error('TIMEOUT'), 2],
    [{ errorMessage: 'RPC_ERROR', code: 403 }, 1], [{ errorMessage: 'RPC_ERROR', code: Symbol() }, 1],
    [{ errorMessage: 'FLOOD_WAIT_90' }, 1]]) {
    let calls = 0;
    const reads = new SweepReads(new SweepTrace());
    await assert.rejects(reads.run('messages.GetDialogs', async () => { calls++; throw failure; }), e => e === failure);
    assert.equal(calls, expected);
  }
});
