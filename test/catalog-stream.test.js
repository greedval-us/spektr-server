import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { startGrpcServer } from '../src/grpc/server.js';
import { grpcLimits } from '../src/config/network.js';
import { catalogFrames } from '../src/grpc/catalog-pages.js';

const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto)).spektr.v1;

test('a single unsplittable catalog entry fails explicitly', () => {
  const serialize = TelegramSessions.service.ListRules.responseSerialize;
  assert.throws(() => [...catalogFrames({ collections: [{ name: 'long field' }] }, serialize, 3)], { code: 'OUT_OF_RANGE' });
});

test('both oversized catalogs stream a consistent snapshot within the unary budget after authorization', async t => {
  const collections = Array.from({ length: 4200 }, (_, i) => ({ id: String(i + 1), name: 'a'.repeat(1000) + i }));
  const rules = [{ id: '42', kind: 'sender' }];
  const scenarios = [{ id: '11', name: 'one' }];
  const handlers = {
    ruleCatalog: { listRules: () => ({ rules, collections, total: 99, collectionsVersion: 'r1' }) },
    capture: { list: () => ({ scenarios, collections }) },
  };
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token: 'fixture', handlers });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => { client.close(); await server.stop(); });
  const metadata = new grpc.Metadata();
  metadata.set('authorization', 'Bearer fixture');
  for (const method of ['Rules', 'CaptureScenarios']) {
    const list = 'List' + method;
    const stream = 'Stream' + method;
    await assert.rejects(Array.fromAsync(client[stream]({})), { code: grpc.status.UNAUTHENTICATED });
    await assert.rejects(new Promise((resolve, reject) => client[list]({}, metadata,
      (error, result) => error ? reject(error) : resolve(result))), { code: grpc.status.OUT_OF_RANGE });
    const pages = await Array.fromAsync(client[stream]({}, metadata));
    assert.ok(pages.length > 1);
    for (const page of pages) {
      assert.ok(TelegramSessions.service[list].responseSerialize(page).length <= grpcLimits.maxFeedPageBytes);
    }
    assert.deepEqual(pages.flatMap(page => page.collections ?? []), collections);
    if (method === 'Rules') {
      assert.equal(pages[0].total, 99);
      assert.equal(pages[0].collectionsVersion, 'r1');
      assert.deepEqual(pages.flatMap(page => page.rules ?? []), rules);
    } else assert.deepEqual(pages.flatMap(page => page.scenarios ?? []), scenarios);
  }
});
