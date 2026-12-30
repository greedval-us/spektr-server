import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { Api, utils } from 'teleproto';
import { captureBatch } from '../src/config/database.js';
import { CollectionPressure, WriteLoad } from '../src/modules/matches/application/write-load.ts';
import { DeliveryResources } from '../src/modules/matches/infrastructure/delivery-resources.ts';
import { processGroupPage } from '../src/modules/matches/infrastructure/telegram/discussion-page.js';

function fixture(cores = 16) {
  let now = 0;
  const counters = { cores, busy: 0, idle: 0, active: 0, inactive: 0 };
  const pool = { waitingCount: 0 };
  const writes = new WriteLoad({ rows: 8, bytes: 1024 });
  const resources = new DeliveryResources(() => ({
    databaseWaiting: pool.waitingCount, writesBusy: writes.busy,
  }), cores, () => ({ ...counters }), () => now);
  function sample(cpu, loop = 20, remaining = 100) {
    now += 1000;
    counters.busy += cpu;
    counters.idle += 100 - cpu;
    counters.active += loop;
    counters.inactive += 100 - loop;
    return resources.snapshot(remaining);
  }
  return { counters, pool, writes, sample, resources };
}

test('system CPU feedback holds at 50–60%, backs off on loop pressure and scales only on demand', () => {
  const { resources, sample, counters } = fixture();
  assert.equal(resources.snapshot().cpuPercent, undefined);
  assert.equal(resources.snapshot().deliveryWidth, 9);
  for (const cpu of [50, 55, 60]) {
    const report = sample(cpu);
    assert.equal(report.cpuPercent, cpu);
    assert.equal(report.deliveryWidth, 9);
  }
  assert.equal(sample(61).deliveryWidth, 4);
  assert.equal(resources.snapshot().resourceReason, 'cpu');
  assert.equal(sample(5, 92).deliveryWidth, 2);
  assert.equal(resources.snapshot().resourceReason, 'loop');
  assert.equal(sample(5, 20, 0).deliveryWidth, 2);
  assert.equal(sample(5).deliveryWidth, 3);
  for (let i = 0; i < 300; i++) assert.equal(resources.snapshot(100).deliveryWidth, 3);
  counters.cores++;
  assert.equal(sample(50).cpuPercent, undefined);
  assert.equal(sample(50).deliveryWidth, 3);
  const large = fixture(256);
  for (let i = 0; i < 64; i++) large.sample(1);
  assert.equal(large.resources.snapshot().deliveryWidth, captureBatch.rows);
  assert.equal(fixture(1).sample(99).deliveryWidth, 1);
});

test('a queue below the reader pause threshold or a waiting pool stops widening immediately', () => {
  const { resources, sample, pool, writes } = fixture();
  const pressure = new CollectionPressure(writes, new WriteLoad({rows: 128}), resources);
  assert.equal(pressure.resources.snapshot().deliveryWidth, 9);
  writes.admit(512);
  assert.equal(pressure.paused, false);
  assert.equal(resources.snapshot().resourceReason, 'writes');
  assert.equal(resources.snapshot().deliveryWidth, 1);
  writes.finish(1, 512, 1, true);
  assert.equal(sample(5).deliveryWidth, 2);
  pool.waitingCount = 1;
  assert.equal(resources.snapshot().deliveryWidth, 1);
  assert.equal(resources.snapshot().resourceReason, 'database');
  pool.waitingCount = 0;
  assert.equal(resources.snapshot().deliveryWidth, 1);
  assert.equal(sample(10).deliveryWidth, 2);
});

test('width changes mid-page preserve every verified comment, including a failed batch on replay', async () => {
  const peer = new Api.PeerChannel({ channelId: 500n });
  const fromId = new Api.PeerChannel({ channelId: 101n });
  const linked = { channelId: utils.getPeerId(fromId), groupId: utils.getPeerId(peer) };
  const date = Math.floor(Date.now()/1000);
  const root = new Api.Message({ id: 5, date, peerId: peer, fromId, message: 'post',
    fwdFrom: new Api.MessageFwdHeader({ date, fromId, channelPost: 9, savedFromPeer: fromId, savedFromMsgId: 9 }) });
  const page = Array.from({ length: 100 }, (_,i) => new Api.Message({ peerId: peer, id: i + 10, date, message: 'sample',
    replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }) }));
  const { pool, resources, sample } = fixture();
  const seen = new Set();
  let requestCount = 0, pending = 0, peak = 0;
  const run = async fail => {
    const attempted = [];
    const result = await processGroupPage({
      localProgress: true, localResources: resources, isActive: () => true, request: fn => fn(),
      client: { getMessages: async () => { requestCount++; return [root]; } },
      async processMessage(message) {
        attempted.push(message.id);
        peak = Math.max(peak, ++pending);
        try {
          await turn();
          if (message.id === 18) pool.waitingCount = 1;
          if (message.id === 19) { pool.waitingCount = 0; sample(15); }
          if (message.id === 20 && fail) throw new Error('write failed');
          seen.add(message.id);
        } finally { pending--; }
      },
    }, { page, peer, start: date, after: 9, linked });
    assert.equal(result.cursor, 109);
    assert.deepEqual(attempted, page.map(m => m.id));
  };
  await assert.rejects(run(true), /write failed/);
  assert.equal(pending, 0);
  assert.equal(peak, 9);
  assert.equal(seen.has(20), false);
  await run(false);
  assert.equal(requestCount, 2);
  assert.deepEqual([...seen].sort((a,b) => a-b), page.map(m => m.id));
});
