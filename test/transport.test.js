import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { startGrpcServer } from '../src/grpc/server.js';
import { TargetBatchImporter } from '../src/modules/targets/application/batch-importer.ts';
import { maxTargetBatchEntries } from '../src/config/telegram.js';

const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto, { defaults: true })).spektr.v1;

async function start(t, add) {
  const token = 'test-only';
  const handlers = { targets: { add, addBatch: new TargetBatchImporter({ add }).run } };
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token, handlers });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => { client.close(); await server.stop(); });
  return (method, request, authorized = true) => {
    const metadata = new grpc.Metadata();
    if (authorized) metadata.set('authorization', 'Bearer ' + token);
    return new Promise((resolve, reject) => client[method](request, metadata, { deadline: Date.now() + 4000 },
      (error, result) => error ? reject(error) : resolve(result)));
  };
}

test('ping checks credentials without listing sessions, target batches authenticate before changes', async t => {
  const rpc = await start(t, assert.fail);
  for (const method of ['ping', 'addTargets']) {
    await assert.rejects(rpc(method, {}, false), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.deepEqual(await rpc('ping', {}), {});
  for (const references of [[], Array(maxTargetBatchEntries + 1).fill('@test')]) {
    await assert.rejects(rpc('addTargets', { references }), { code: grpc.status.INVALID_ARGUMENT });
  }
});

test('target batches return only confirmed ids, skip invalid rows, and report the first interruption safely', async t => {
  const requests = [];
  const rpc = await start(t, async ({ reference, refreshMemberships }) => {
    requests.push([reference, refreshMemberships]);
    if (reference === 'bad!') throw Object.assign(new Error(), { code: 'INVALID_ARGUMENT' });
    if (reference === '@stop') throw Object.assign(new Error('private'), { code: 'postgres-detail' });
    return { id: '9007199254740993' };
  });
  const result = await rpc('addTargets', { references: ['@one', 'bad!', 't.me/one', '@stop', '@last'], refreshMemberships: true });
  assert.deepEqual(requests, [['@one', true], ['bad!', false], ['t.me/one', false], ['@stop', false]]);
  assert.deepEqual(result, { targetIds: ['9007199254740993', '', '9007199254740993'], errorCode: 'INTERNAL', duplicateIndexes: [] });
  const next = await rpc('addTargets', { references: ['@two'] });
  assert.deepEqual(next, { targetIds: ['9007199254740993'], errorCode: '', duplicateIndexes: [] });
  assert.deepEqual(requests.at(-1), ['@two', false]);
});

test('a cancelled target import cannot start more writes', async () => {
  const calls = [];
  const add = async ({ reference }) => { calls.push(reference); return { id: '1' }; };
  await assert.rejects(new TargetBatchImporter({ add }).run({ references: ['@one', '@two'] }, () => calls.length > 0),
    { code: 'CANCELLED' });
  assert.deepEqual(calls, ['@one']);
});
