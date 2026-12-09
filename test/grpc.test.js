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

test('deletion authenticates the client and returns the transfer summary', async t => {
  const counts = { accountName: 'work', queuedCount: 3, coveredCount: 2, needsInviteCount: 1 };
  const remove = t.mock.fn(async request => {
    assert.deepEqual(request, { accountName: 'work' });
    return counts;
  });
  const client = await serve(t, { remove });
  const request = headers => new Promise((resolve, reject) => {
    client.deleteSession({ accountName: 'work' }, headers, options(), (error, result) => error ? reject(error) : resolve(result));
  });
  await assert.rejects(request(new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  assert.deepEqual(await request(metadata), counts);
  assert.equal(remove.mock.callCount(), 1);
});

test('group deletion and retry authenticate and route the exact selection', async t => {
  const id = '9007199254740995';
  const membership = { accountName: 'offline', chatId: '-9007199254740997' };
  const remove = t.mock.fn(async () => ({ id, status: 'removing' }));
  const retry = t.mock.fn(async () => ({ id, status: 'pending' }));
  const client = await serve(t, { targets: { remove, retry } });
  const rpc = (name, args, headers = metadata) => new Promise((resolve, reject) =>
    client[name](args, headers, options(), (error, result) => error ? reject(error) : resolve(result)));
  for (const method of ['deleteTarget', 'retryTarget']) {
    await assert.rejects(rpc(method, { id }, new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  }
  await assert.rejects(rpc('deleteTarget', {}), { code: grpc.status.INVALID_ARGUMENT });
  assert.equal((await rpc('deleteTarget', { id, expectedAccountName: '' })).status, 'removing');
  assert.equal((await rpc('deleteTarget', { membership })).status, 'removing');
  assert.equal((await rpc('retryTarget', { id })).status, 'pending');
  assert.deepEqual(remove.mock.calls.map(call => call.arguments), [[{ id, expectedAccountName: '' }], [membership]]);
  assert.deepEqual(retry.mock.calls.map(call => call.arguments), [[{ id }]]);
});

test('participation forwards only recognized precondition reasons on the participation RPC', async t => {
  let code = 'FAILED_PRECONDITION';
  let participationReason = 'cleanup_running';
  const deny = () => { throw Object.assign(new Error('private detail'), { code, participationReason }); };
  const client = await serve(t, { setParticipation: deny, connect: deny });
  const request = () => new Promise((resolve, reject) => client.setParticipation(
    { accountName: 'work', enabled: true }, metadata, options(), (error, reply) => error ? reject(error) : resolve(reply)));
  const check = (result, expected) => assert.rejects(result, error => {
    assert.equal(error.code, grpc.status[code]);
    assert.deepEqual(error.metadata.get('spektr-participation-reason'), expected);
    assert.doesNotMatch(error.details, /private/);
    return true;
  });
  await check(request(), ['cleanup_running']);
  await check(connect(client), []);
  participationReason = 'private detail';
  await check(request(), []);
  code = 'INTERNAL';
  participationReason = 'session_busy';
  await check(request(), []);
});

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

test('shutdown closes a login waiting for device authorization', { timeout: 6000 }, async t => {
  const checking = Promise.withResolvers();
  const approval = Promise.withResolvers();
  let logins = 0;
  const server = await startGrpcServer({
    host: '127.0.0.1', port: 0, token: 'server-token',
    handlers: { create() { logins++; return connected; } },
    clientAccess: {
      accepts() {
        checking.resolve();
        return approval.promise;
      },
    },
  });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => {
    approval.resolve(false);
    client.close();
    await server.stop();
  });
  const call = client.createSession(metadata, options());
  const failed = once(call, 'error');
  call.write(start);
  await checking.promise;
  const shutdown = server.stop();
  approval.resolve(true);
  assert.equal((await failed)[0].code, grpc.status.UNAVAILABLE);
  await shutdown;
  assert.equal(logins, 0);
});

test('queue management authenticates clients and forwards the membership refresh flag', async t => {
  const target = { id: '17', reference: '@fixture', accountName: '', status: 'pending', chatId: '' };
  const session = { accountName: 'reader', userId: '99', connected: true, acceptsJoins: true };
  const calls = [];
  const page = { accountName: 'reader', category: 'joined', beforeId: '66', limit: 25 };
  const client = await serve(t, {
    listSessions() { return { sessions: [session] }; },
    listSessionMemberships({ accountName }) {
      assert.equal(accountName, 'reader');
      return { memberships: [{ chatId: '-72', title: 'Group before Spektr', kind: 'group' }], syncState: 'ready' };
    },
    getSessionMembership(request) {
      assert.deepEqual(request, { accountName: 'reader', chatId: '-72' });
      return { membership: { chatId: '-72', title: 'Previous group', kind: 'group' },
        participantCount: 0, description: '', forum: false, source: 'cached' };
    },
    setParticipation(request) {
      calls.push(['participation', request.accountName, request.enabled]);
      return { ...session, acceptsJoins: request.enabled };
    },
    targets: {
      add(request) { calls.push(['add', request.reference, request.refreshMemberships]); return target; },
      list() { return { targets: [target] }; },
      listSession(request) { calls.push(['listSession', request]); return { targets: [], nextBeforeId: '' }; },
    },
  });
  function rpc(method, request, headers = metadata) {
    return new Promise((resolve, reject) => client[method](request, headers, options(),
      (error, reply) => error ? reject(error) : resolve(reply)));
  }
  for (const [method, request] of [
    ['listSessions', {}], ['setParticipation', { accountName: 'reader', enabled: false }],
    ['addTarget', { reference: '@fixture' }], ['listTargets', {}],
    ['listSessionTargets', page],
    ['listSessionMemberships', { accountName: 'reader' }],
    ['getSessionMembership', { accountName: 'reader', chatId: '-72' }],
  ]) {
    await assert.rejects(rpc(method, request, new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.deepEqual(await rpc('listSessions', {}), { sessions: [session] });
  assert.deepEqual(await rpc('addTarget', { reference: target.reference, refreshMemberships: true }), target);
  assert.deepEqual((await rpc('listTargets', {})).targets, [target]);
  assert.equal((await rpc('listSessionTargets', page)).nextBeforeId, '');
  assert.equal((await rpc('listSessionMemberships', { accountName: 'reader' })).memberships[0].title, 'Group before Spektr');
  const details = await rpc('getSessionMembership', { accountName: 'reader', chatId: '-72' });
  assert.equal(details.participantCount, 0);
  assert.equal(details.forum, false);
  assert.equal(details.description, '');
  assert.equal(details.role, undefined);
  assert.equal((await rpc('setParticipation', { accountName: 'reader', enabled: false })).acceptsJoins, false);
  await assert.rejects(rpc('setParticipation', { accountName: 'reader' }), { code: grpc.status.INVALID_ARGUMENT });
  assert.deepEqual(calls, [['add', '@fixture', true], ['listSession', page], ['participation', 'reader', false]]);
});
