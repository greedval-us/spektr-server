import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { Api } from 'teleproto';
import { RPCMessageToError } from 'teleproto/errors';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { createTargetService } from '../src/db/targets.js';
import { startGrpcServer } from '../src/grpc/server.js';
import { createTargetMembership } from '../src/modules/targets/infrastructure/telegram/targets.js';

const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto)).spektr.v1;

const databaseTest = {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the group lifecycle test',
};

async function createTestDatabase(t) {
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = 'spektr_group_' + randomUUID().replaceAll('-', '');
  const admin = createPool(url.toString());
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  return pool;
}

async function groupRpc(t, targets) {
  const token = 'group-lifecycle-fixture';
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token, handlers: { targets } });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => { client.close(); await server.stop(); });
  const headers = new grpc.Metadata();
  headers.set('authorization', 'Bearer ' + token);
  return (method, request) => promisify(client[method].bind(client))(request, headers, { deadline: Date.now() + 10000 });
}

test('gRPC and the worker retry a group, then complete its requested removal when the account reconnects', databaseTest, async t => {
  const pool = await createTestDatabase(t);
  const chatId = '-9007199254740993';
  const reader = { accountName: 'reader', userId: '42' };
  let online = true;
  let inspections = 0;
  const joins = [];
  const leaves = [];
  const monitor = {
    connectedSessions: () => online ? [reader] : [],
    targetAccount(name) {
      assert.ok(online);
      assert.equal(name, reader.accountName);
      return {
        userId: reader.userId,
        async inspect() {
          inspections++;
          if (inspections === 1) throw Object.assign(new Error(), { code: 'UNAVAILABLE', retryable: true });
          if (inspections === 2) throw Object.assign(new Error(), { code: 'PERMISSION_DENIED', retryable: false });
          return { status: 'not_joined', chatId };
        },
        async join(reference) { joins.push(reference.chatId); return { status: 'joined', chatId }; },
        async leaveGroup(id) { leaves.push(id); return 'left'; },
      };
    },
  };
  const targets = createTargetService({ pool, monitor });
  const rpc = await groupRpc(t, targets);
  const list = async () => (await rpc('listTargets', {})).targets ?? [];

  const { id } = await rpc('addTarget', { reference: '@reading_room' });
  assert.equal(await targets.processNext(), true);
  const [scheduled] = await list();
  assert.equal(scheduled.failureReason, 'temporary');
  assert.equal(scheduled.attemptCount, 1);
  assert.ok(Date.parse(scheduled.nextAttemptAt) > Date.now());
  assert.equal(await targets.processNext(), false);
  await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [id]);
  assert.equal(await targets.processNext(), true);
  assert.equal((await list())[0].status, 'failed');
  assert.equal((await rpc('retryTarget', { id })).id, id);
  assert.equal(await targets.processNext(), true);
  assert.deepEqual(joins, [chatId]);
  assert.equal((await list())[0].status, 'joined');

  const memberships = createMembershipStore(pool);
  await memberships.replace(reader.accountName, reader.userId, [{ chatId, kind: 'channel', title: 'Reading room', username: 'reading_room' }]);
  online = false;
  assert.deepEqual(await rpc('deleteTarget', { id }), { id, status: 'removing' });
  assert.equal((await list())[0].status, 'removing');
  assert.equal(await targets.processNext(), false);
  online = true;
  assert.equal(await targets.processNext(), true);
  assert.deepEqual(leaves, [chatId]);
  assert.deepEqual(await list(), []);
  assert.deepEqual((await memberships.list({ accountName: reader.accountName })).memberships, []);
  assert.equal(await targets.processNext(), false);
});

test('a bare invite hash creates one application and its approval survives an expired link and a paused account', databaseTest, async t => {
  const pool = await createTestDatabase(t);
  const reader = { accountName: 'reader', userId: '17' };
  const hash = 'Ab_CD123-efGH789';
  let applications = 0;
  let checkResult = 'pending';
  const membership = createTargetMembership(async request => {
    assert.equal(request.hash, hash);
    if (request instanceof Api.messages.ImportChatInvite) {
      applications++;
      throw RPCMessageToError({ errorCode: 400, errorMessage: 'INVITE_REQUEST_SENT' }, request);
    }
    assert.ok(request instanceof Api.messages.CheckChatInvite);
    if (checkResult === 'expired') throw RPCMessageToError({ errorCode: 400, errorMessage: 'INVITE_HASH_EXPIRED' }, request);
    if (checkResult === 'approved') return new Api.ChatInviteAlready({ chat: new Api.Chat({ id: 427n }) });
    return new Api.ChatInvite({ requestNeeded: true });
  });
  const monitor = { connectedSessions: () => [reader], targetAccount: () => ({ ...membership, userId: reader.userId }) };
  const targets = createTargetService({ pool, monitor });
  const rpc = await groupRpc(t, targets);
  const { id } = await rpc('addTarget', { reference: hash });
  for (const reference of ['+' + hash, 'https://t.me/joinchat/' + hash, 'tg://join?invite=' + hash]) {
    assert.equal((await rpc('addTarget', { reference })).id, id);
  }
  const inspect = async () => (await rpc('listTargets', {})).targets[0];
  assert.equal(await targets.processNext(), true);
  assert.equal((await inspect()).status, 'awaiting_approval');
  assert.ok(Date.parse((await inspect()).nextCheckAt) > Date.now());
  assert.equal(await targets.processNext(), false);
  await pool.query('UPDATE telegram_accounts SET accepts_joins = false WHERE account = $1', [reader.accountName]);
  const checkAgain = async () => {
    await pool.query('UPDATE telegram_join_targets SET next_join_at = now() WHERE id = $1', [id]);
    assert.equal(await targets.processNext(), true);
    return inspect();
  };
  checkResult = 'expired';
  const waiting = await checkAgain();
  assert.equal(waiting.status, 'awaiting_approval');
  assert.equal(waiting.failureReason, 'expired_invite');
  assert.ok(waiting.nextCheckAt);
  assert.equal(waiting.nextAttemptAt, undefined);
  checkResult = 'approved';
  const joined = await checkAgain();
  assert.equal(joined.status, 'joined');
  assert.equal(joined.accountName, reader.accountName);
  assert.equal(joined.chatId, '-427');
  assert.equal(applications, 1);
});
