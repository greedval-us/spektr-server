import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { startGrpcServer } from '../src/grpc/server.js';

const protoFile = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(protoFile, { enums: String })).spektr.v1;
const metadata = new grpc.Metadata();
metadata.set('authorization', 'Bearer test-token');
const start = { start: { accountName: 'work', phoneNumber: '+15555550123' } };
const connected = { accountName: 'work', userId: '9007199254740993' };

async function serve(t, handlers) {
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token: 'test-token', handlers });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => {
    client.close();
    await server.stop();
  });
  return client;
}

function options() {
  return { deadline: Date.now() + 4000 };
}

function connect(client, headers = metadata) {
  return new Promise((resolve, reject) => {
    client.connectSession({ accountName: 'work' }, headers, options(), (error, response) => {
      if (error) reject(error);
      else resolve(response);
    });
  });
}

test('unary connect requires one valid bearer token and returns the string user ID', async t => {
  let requests = 0;
  const client = await serve(t, {
    async connect(request) {
      requests++;
      assert.deepEqual(request, { accountName: 'work' });
      return connected;
    },
  });
  const combined = new grpc.Metadata();
  combined.set('authorization', 'Bearer test-token, Bearer test-token');
  const wrong = new grpc.Metadata();
  wrong.set('authorization', 'Bearer incorrect');
  for (const headers of [new grpc.Metadata(), wrong, combined]) {
    await assert.rejects(connect(client, headers), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.deepEqual(await connect(client), connected);
  assert.equal(requests, 1);
});

test('stream completes a challenge exchange after the client half-closes with its last answer', async t => {
  const answers = ['12345', ' a password ', 'mail@example.org', '54321'];
  const kinds = ['PHONE_CODE', 'PASSWORD', 'EMAIL_ADDRESS', 'EMAIL_CODE'];
  const client = await serve(t, {
    async create({ accountName, phoneNumber, ask, signal }) {
      assert.equal(accountName, 'work');
      assert.equal(phoneNumber, '+15555550123');
      assert.equal(signal.aborted, false);
      for (const [index, kind] of kinds.entries()) assert.equal(await ask(kind), answers[index]);
      return connected;
    },
  });
  const call = client.createSession(metadata, options());
  call.write(start);
  let index = 0;
  let result;
  for await (const event of call) {
    if (event.challenge) {
      assert.equal(event.challenge.kind, kinds[index]);
      call.write({ answer: { value: answers[index++] } });
      if (index === kinds.length) call.end();
    } else {
      result = event.connected;
    }
  }
  assert.equal(index, kinds.length);
  assert.deepEqual(result, connected);
});

test('stream rejects unauthorized, out-of-order and incomplete exchanges', async t => {
  const client = await serve(t, {
    async create({ ask }) {
      await ask('PHONE_CODE');
      return connected;
    },
  });
  for (const [headers, requests, code] of [
    [new grpc.Metadata(), [start], grpc.status.UNAUTHENTICATED],
    [metadata, [], grpc.status.INVALID_ARGUMENT],
    [metadata, [{ answer: { value: '12345' } }], grpc.status.INVALID_ARGUMENT],
    [metadata, [start, start], grpc.status.INVALID_ARGUMENT],
    [metadata, [start], grpc.status.INVALID_ARGUMENT],
  ]) {
    const call = client.createSession(headers, options());
    const failed = once(call, 'error');
    for (const request of requests) call.write(request);
    call.end();
    assert.equal((await failed)[0].code, code);
  }
});

test('client cancellation aborts the login and rejects its pending question', { timeout: 6000 }, async t => {
  const clean = Promise.withResolvers();
  const client = await serve(t, {
    async create({ ask, signal }) {
      try {
        await ask('PASSWORD');
      } finally {
        clean.resolve(signal.aborted);
      }
    },
  });
  const call = client.createSession(metadata, options());
  const failed = once(call, 'error');
  call.write(start);
  await once(call, 'data');
  call.cancel();
  assert.equal((await failed)[0].code, grpc.status.CANCELLED);
  assert.equal(await clean.promise, true);
});

test('application error codes are mapped without echoing sensitive details', async t => {
  const client = await serve(t, {
    connect() { throw Object.assign(new Error('secret from the service'), { code: 'NOT_FOUND' }); },
    create() { throw new Error('secret from the service'); },
  });
  const safe = code => error => error.code === code && !error.details.includes('secret');
  await assert.rejects(connect(client), safe(grpc.status.NOT_FOUND));
  const call = client.createSession(metadata, options());
  const failed = once(call, 'error');
  call.end(start);
  assert.ok(safe(grpc.status.INTERNAL)((await failed)[0]));
});
