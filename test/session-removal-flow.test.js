import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { listAccountNames } from '../src/config/index.js';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { listSessionInfo } from '../src/modules/sessions/infrastructure/postgres/participation.js';
import { SessionCatalog } from '../src/modules/sessions/infrastructure/files.js';
import { removeSessionData } from '../src/modules/sessions/infrastructure/postgres/remove-session.js';
import { createTargetService } from '../src/db/targets.js';
import { startGrpcServer } from '../src/grpc/server.js';
import { createSessionService } from '../src/modules/sessions/index.ts';

const proto = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(proto)).spektr.v1;
const databaseUrl = process.env.TEST_DATABASE_URL;

test('deleting an offline session through gRPC preserves its chats and schedules just the missing join when a session connects', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL session removal flow',
}, async t => {
  const schema = 'spektr_removal_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);

  const directory = await mkdtemp(join(tmpdir(), 'spektr-removal-flow-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'retired.session'), 'test-retired');
  await writeFile(join(directory, 'reader.session'), 'test-reader');
  const news = { chatId: '-10005501', username: 'local_news', title: 'Local News', kind: 'channel' };
  const club = { chatId: '-10005502', username: 'book_club', title: 'Book Club', kind: 'group' };
  const memberships = createMembershipStore(pool);
  await memberships.replace('retired', '11', [news, club]);
  await memberships.replace('reader', '22', [club]);

  const reader = { accountName: 'reader', userId: '22' };
  const online = [];
  const joined = [];
  const monitor = {
    connectedSessions: () => online,
    targetAccount(name) {
      assert.equal(name, reader.accountName);
      return {
        userId: reader.userId,
        async inspect() { return { status: 'not_joined', chatId: news.chatId }; },
        async join(reference) {
          joined.push([name, reference]);
          return { status: 'joined', chatId: news.chatId };
        },
      };
    },
  };
  const targets = createTargetService({ pool, monitor, listSavedSessions: () => listAccountNames(directory) });
  const sessions = createSessionService({
    directory, apiId: 123, apiHash: 'a'.repeat(32),
    prepareRemoval(name) { assert.ok(!online.some(session => session.accountName === name)); },
    removeData: (name, remaining) => removeSessionData(pool, name, remaining),
    connect({ name, session }) {
      assert.equal(name, reader.accountName);
      assert.equal(session, 'test-reader');
      online.push(reader);
      return reader;
    },
  });
  const token = 'test-session-removal-token-1234567890';
  const catalog = new SessionCatalog(directory, (names, active) => listSessionInfo(pool, names, active));
  const handlers = { ...sessions, targets, listSessions: () => catalog.list(online) };
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token, handlers });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => { client.close(); await server.stop(); });
  const metadata = new grpc.Metadata();
  metadata.set('authorization', 'Bearer ' + token);
  const rpc = (method, request) => promisify(client[method].bind(client))(request, metadata, { deadline: Date.now() + 10000 });
  const list = async () => {
    const { targets } = await rpc('listTargets', {});
    return targets.map(row => [row.reference, row.chatId, row.status, row.accountName]).sort();
  };
  const retired = (await rpc('listSessions', {})).sessions.find(row => row.accountName === 'retired');
  const selected = { accountName: retired.accountName, expectedRevision: retired.revision };
  await assert.rejects(rpc('deleteSessionChecked', { accountName: 'retired' }), { code: grpc.status.FAILED_PRECONDITION });
  assert.deepEqual(await rpc('deleteSessionChecked', selected),
    { accountName: 'retired', queuedCount: 1, coveredCount: 1, needsInviteCount: 0 });
  assert.deepEqual(await readdir(directory), ['reader.session']);
  assert.equal(await targets.processNext(), false);
  const covered = ['@book_club', club.chatId, 'already_member', 'reader'];
  assert.deepEqual(await list(), [covered, ['@local_news', news.chatId, 'pending', '']]);
  assert.deepEqual(await rpc('connectSession', { accountName: 'reader' }), reader);
  assert.equal(await targets.processNext(), true);
  assert.equal(await targets.processNext(), false);
  assert.deepEqual(joined, [['reader', { kind: 'username', value: news.username, chatId: news.chatId }]]);
  assert.deepEqual(await list(), [covered, ['@local_news', news.chatId, 'joined', 'reader']]);
  await writeFile(join(directory, 'retired.session'), 'replacement');
  await assert.rejects(rpc('deleteSessionChecked', selected), { code: grpc.status.ABORTED });
  const { sessions: current } = await rpc('listSessions', {});
  assert.notEqual(current.find(row => row.accountName === 'retired').revision, selected.expectedRevision);
  assert.equal(current.find(row => row.accountName === 'reader').revision, undefined);
});
