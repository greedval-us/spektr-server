import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { startGrpcServer } from '../src/grpc/server.js';
import { createSessionService } from '../src/modules/sessions/index.ts';
import { authorizeTelegram } from '../src/modules/sessions/infrastructure/telegram/authorize.js';
import { createTelegramMonitor } from '../src/telegram/client.js';

const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto, { enums: String })).spektr.v1;
const api = { apiId: 12345, apiHash: 'a'.repeat(32) };
const token = 'integration-only-token-with-at-least-32-characters';
const expected = { accountName: 'reader', userId: '9007199254740993' };

// Telegram's standard public 2048-bit SRP modulus, used by Teleproto's real password flow.
const prime = Buffer.from([
  'c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f',
  '48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c37',
  '20fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f6424',
  '77fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4a',
  '4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754',
  'fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4',
  'e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0',
  'd8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b',
].join(''), 'hex');

async function mockTelegramTransport(t) {
  const key = Buffer.alloc(256, 7);
  const seed = new StringSession('1' + Buffer.concat([Buffer.from([2, 192, 0, 2, 1, 1, 187]), key]).toString('base64'));
  await seed.load();
  let authorized = false;
  const self = new Api.User({ id: BigInt(expected.userId), accessHash: 42n, self: true });
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    if (!this.session.authKey) {
      this.session.setDC(seed.dcId, seed.serverAddress, seed.port);
      this.session.authKey = seed.authKey;
    }
  });
  t.mock.method(TelegramClient.prototype, 'invoke', async function (request) {
    if (request instanceof Api.updates.GetState) throw Object.assign(new Error(), { code: 401 });
    if (request instanceof Api.auth.SendCode) {
      assert.equal(request.phoneNumber, '+15555550123');
      return new Api.auth.SentCode({ type: new Api.auth.SentCodeTypeApp({ length: 5 }), phoneCodeHash: 'test-hash' });
    }
    if (request instanceof Api.auth.SignIn) {
      assert.equal(request.phoneCode, '12345');
      throw Object.assign(new Error(), { errorMessage: 'SESSION_PASSWORD_NEEDED' });
    }
    if (request instanceof Api.account.GetPassword) {
      return new Api.account.Password({
        srpId: 37n, srp_B: Buffer.alloc(256, 31),
        currentAlgo: new Api.PasswordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow({
          salt1: Buffer.alloc(16, 1), salt2: Buffer.alloc(16, 2), g: 3, p: prime,
        }),
      });
    }
    if (request instanceof Api.auth.CheckPassword) {
      assert.equal(request.password.srpId, 37n);
      assert.equal(request.password.M1.length, 32);
      authorized = true;
      return new Api.auth.Authorization({ user: self });
    }
    if (request instanceof Api.users.GetUsers) {
      assert.ok(authorized && key.equals(this.session.authKey.getKey()));
      return [self];
    }
    assert.fail('Unexpected Telegram RPC ' + request.className);
  });
  return key;
}

async function startService(directory) {
  const monitor = createTelegramMonitor({ ...api, onMessage() {} });
  const handlers = createSessionService({ ...api, directory, authorize: authorizeTelegram, connect: monitor.connect });
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token, handlers });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  return { client, async stop() {
    client.close();
    await server.stop();
    await monitor.stop();
  } };
}

test('gRPC creates a two-factor session and reconnects it from disk after a service restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-session-rpc-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = await mockTelegramTransport(t);
  const headers = new grpc.Metadata();
  headers.set('authorization', 'Bearer ' + token);
  const first = await startService(directory);
  try {
    const call = first.client.createSession(headers, { deadline: Date.now() + 10_000 });
    call.write({ start: { accountName: 'reader', phoneNumber: '+15555550123' } });
    const events = [];
    for await (const event of call) {
      if (event.challenge?.kind === 'PHONE_CODE') {
        events.push('PHONE_CODE');
        call.write({ answer: { value: '12345' } });
      } else if (event.challenge?.kind === 'PASSWORD') {
        events.push('PASSWORD');
        call.end({ answer: { value: 'test-password' } });
      } else {
        events.push(event.connected);
      }
    }
    assert.deepEqual(events, ['PHONE_CODE', 'PASSWORD', expected]);
    const persisted = new StringSession(await readFile(join(directory, 'reader.session'), 'utf8'));
    await persisted.load();
    assert.ok(key.equals(persisted.authKey.getKey()));
  } finally {
    await first.stop();
  }

  const second = await startService(directory);
  try {
    const result = await new Promise((resolve, reject) => {
      second.client.connectSession({ accountName: 'reader' }, headers, { deadline: Date.now() + 5_000 },
        (error, identity) => error ? reject(error) : resolve(identity));
    });
    assert.deepEqual(result, expected);
  } finally {
    await second.stop();
  }
});
