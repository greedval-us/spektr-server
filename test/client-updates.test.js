import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { ClientReleases } from '../src/modules/updates/releases.ts';
import { startGrpcServer } from '../src/grpc/server.js';

test('client releases authenticate both methods and stream only the selected artifact', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'updates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const proto = fileURLToPath(new URL('../proto/spektr/v1/client_access.proto', import.meta.url));
  const { ClientUpdates } = grpc.loadPackageDefinition(loader.loadSync(proto, { defaults: true })).spektr.v1;
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token: 'test', handlers: {},
    releases: new ClientReleases(dir) });
  t.after(() => server.stop());
  const client = new ClientUpdates('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(() => client.close());
  const auth = new grpc.Metadata();
  auth.set('authorization', 'Bearer test');
  const latest = (variant, headers = auth) => new Promise((resolve, reject) =>
    client.latest({ variant }, headers, (error, result) => error ? reject(error) : resolve(result)));
  const download = async (version, headers = auth) => {
    const chunks = [];
    for await (const chunk of client.download({ variant: 'portable', version }, headers)) chunks.push(chunk.data);
    return Buffer.concat(chunks);
  };
  await assert.rejects(latest('setup', new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  await assert.rejects(download('1.2.3', new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  await assert.rejects(latest('../setup'), { code: grpc.status.INVALID_ARGUMENT });
  await assert.rejects(download('../secret'), { code: grpc.status.INVALID_ARGUMENT });
  assert.equal((await latest('setup')).manifest.length, 0);
  const bytes = Buffer.alloc(600000, 17);
  await writeFile(join(dir, 'portable-1.2.3.exe'), bytes);
  await writeFile(join(dir, 'portable.json'), JSON.stringify({ manifest: 'YWJj', signature: 'ZA==' }));
  assert.equal((await latest('portable')).manifest.toString(), 'abc');
  assert.deepEqual(await download('1.2.3'), bytes);
});
