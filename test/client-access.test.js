import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { createPool, migrate } from '../src/db/index.js';
import { createClientAccess } from '../src/grpc/client-access.js';
import { grpcConfig } from '../src/grpc/config.js';
import { startGrpcServer } from '../src/grpc/server.js';

function service(file, name) {
  const path = fileURLToPath(new URL('../proto/spektr/v1/' + file, import.meta.url));
  return grpc.loadPackageDefinition(loader.loadSync(path)).spektr.v1[name];
}

const ClientAccess = service('client_access.proto', 'ClientAccess');
const TelegramSessions = service('telegram_sessions.proto', 'TelegramSessions');
const newProof = () => randomBytes(32).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');

test('enrollment uses a separate public service; only a verified device bearer opens the sessions RPC', async t => {
  const token = 'sc1.' + randomBytes(32).toString('base64url');
  const proof = newProof();
  const code = '8AFBC12D';
  let allowed = false;
  const server = await startGrpcServer({
    host: '127.0.0.1', port: 0, token: 'other-credential',
    handlers: { listSessions: () => ({ sessions: [] }) },
    clientAccess: {
      request(input, peer) {
        assert.equal(typeof peer, 'string');
        assert.equal(input.proof, proof);
        return allowed ? { token } : { approvalCode: code };
      },
      accepts: async presented => allowed && presented === token,
    },
  });
  const endpoint = '127.0.0.1:' + server.port;
  const access = new ClientAccess(endpoint, grpc.credentials.createInsecure());
  const sessions = new TelegramSessions(endpoint, grpc.credentials.createInsecure());
  t.after(async () => { access.close(); sessions.close(); await server.stop(); });
  const ask = () => new Promise((resolve, reject) => access.requestAccess({ proof }, (err, r) => err ? reject(err) : resolve(r)));
  function list(bearer) {
    const metadata = new grpc.Metadata();
    metadata.set('authorization', 'Bearer ' + bearer);
    return new Promise((resolve, reject) => sessions.listSessions({}, metadata, (err, r) => err ? reject(err) : resolve(r)));
  }
  assert.deepEqual(await ask(), { approvalCode: code });
  for (const value of [code, proof, token]) await assert.rejects(list(value), { code: grpc.status.UNAUTHENTICATED });
  allowed = true;
  assert.deepEqual(await ask(), { token });
  await list(token);
  await list('other-credential');
  await assert.rejects(list(proof), { code: grpc.status.UNAUTHENTICATED });
});

test('enrollment validates inputs before touching storage and non-local listeners require TLS', async () => {
  const access = createClientAccess(null);
  for (const proof of ['short', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'z'.repeat(64)]) {
    await assert.rejects(access.request({ proof }, 'peer'), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(access.approve('0123ABCD', proof), { code: 'INVALID_ARGUMENT' });
  }
  for (const code of ['../invalid', '0123abcD', '0123ABC', '0123ABCDE', '0123ABCG']) {
    await assert.rejects(access.approve(code), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(await access.accepts('not-a-device-token'), false);
  await assert.rejects(grpcConfig({ GRPC_HOST: '0.0.0.0' }, '.'), /TLS/);
  const env = { GRPC_HOST: '0.0.0.0', GRPC_TOKEN: randomBytes(32).toString('hex') };
  await assert.rejects(grpcConfig({ ...env, GRPC_BIND_IP: '127.0.0.1' }, '.'), /TLS/);
  await assert.rejects(grpcConfig({ ...env, GRPC_PUBLISHED_IP: '192.0.2.1' }, '.'), /TLS/);
  assert.equal((await grpcConfig({ ...env, GRPC_PUBLISHED_IP: '127.0.0.1' }, '.')).host, env.GRPC_HOST);
});

const databaseUrl = process.env.TEST_DATABASE_URL;
test('PostgreSQL pairs one proof to an approved, repeatable device credential and limits unapproved requests', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL enrollment test',
}, async t => {
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  t.after(() => admin.end());
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  try {
    await migrate(pool);
    const access = createClientAccess(pool);
    const proof = newProof();
    const ask = (secret = proof, port = 12345) => access.request({ proof: secret }, '127.0.0.1:' + port);
    const [first, next] = await Promise.all([ask(), ask()]);
    assert.deepEqual(first, next);
    assert.match(first.approvalCode, /^[0-9A-F]{8}$/);
    assert.equal(await access.approve(first.approvalCode, hash(newProof())), false);
    assert.deepEqual(await ask(), first);
    assert.equal(await access.approve(first.approvalCode, hash(proof)), true);
    const result = await ask();
    assert.match(result.token, /^sc1\.[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(await ask(), result);
    assert.equal(await createClientAccess(pool).accepts(result.token), true);
    assert.equal(await access.accepts(proof), false);
    assert.equal(await access.accepts('sc1.' + randomBytes(32).toString('base64url')), false);
    assert.deepEqual((await pool.query("SELECT encode(token_hash, 'hex') AS hash FROM client_access_tokens")).rows, [{ hash: hash(result.token) }]);
    await pool.query("UPDATE client_access_requests SET expires_at = now() - interval '1 minute'");
    assert.equal(await access.approve(first.approvalCode), false);
    // Changing the lifetime in this isolated schema must affect issuance and approval together.
    await pool.query("ALTER TABLE client_access_requests ALTER COLUMN expires_at SET DEFAULT (now() + interval '2 minutes')");
    const renewed = await ask();
    assert.ok(renewed.approvalCode);
    const remaining = async () => (await pool.query(`
      SELECT expires_at BETWEEN now() + interval '1 minute' AND now() + interval '2 minutes' AS valid
      FROM client_access_requests WHERE approval_code = $1`, [renewed.approvalCode])).rows[0].valid;
    assert.equal(await remaining(), true);
    await pool.query("UPDATE client_access_requests SET expires_at = now() + interval '30 seconds'");
    assert.equal(await access.approve(renewed.approvalCode), true);
    assert.equal(await remaining(), true);
    for (let index = 1; index < 8; index++) assert.ok((await ask(newProof(), 1000 + index)).approvalCode);
    await assert.rejects(ask(newProof(), 9999), { code: 'RESOURCE_EXHAUSTED' });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  }
});
