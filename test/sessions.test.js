import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSessionService } from '../src/modules/sessions/index.ts';
import { sessionFiles, SessionCatalog } from '../src/modules/sessions/infrastructure/files.js';
import { listAccountNames, removingSessionSuffix, sessionSuffix } from '../src/config/index.js';
import { grpcToken } from '../src/config/secrets.js';

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-sessions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const connect = t.mock.fn(async ({ name }) => ({ accountName: name, userId: '9007199254740993' }));
  const authorize = t.mock.fn(async ({ phoneNumber }) => 'key-' + phoneNumber);
  const service = createSessionService({
    directory, apiId: 123, apiHash: 'a'.repeat(32), connect, authorize, ...overrides,
  });
  return { directory, connect, authorize, service };
}

const input = { accountName: 'work', phoneNumber: '+15555550123', signal: new AbortController().signal };

async function select(directory) {
  const { revision } = await sessionFiles(directory, input.accountName).snapshot();
  return { accountName: input.accountName, expectedRevision: revision };
}

test('create activates the stored session immediately and connect works on an existing file', async t => {
  const { service, directory, authorize, connect } = await fixture(t);
  const created = await service.create(input);
  assert.deepEqual(created, { accountName: 'work', userId: '9007199254740993' });
  assert.deepEqual(await service.connect({ accountName: 'work' }), created);
  assert.equal(await readFile(join(directory, 'work.session'), 'utf8'), 'key-+15555550123');
  assert.equal(connect.mock.calls[1].arguments[0].session, 'key-+15555550123');
  await assert.rejects(service.create(input), { code: 'ALREADY_EXISTS' });
  assert.equal(authorize.mock.callCount(), 1);
  assert.equal(authorize.mock.calls[0].arguments[0].accountName, 'work');
  await assert.rejects(service.connect({ accountName: '../wrong' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.connect({ accountName: 'missing' }), { code: 'NOT_FOUND' });
});

test('a pending login reserves only its own name and cancellation leaves it reusable', async t => {
  const started = Promise.withResolvers();
  const suspended = Promise.withResolvers();
  const { directory, service } = await fixture(t, {
    authorize: async ({ phoneNumber }) => {
      if (phoneNumber === input.phoneNumber) { started.resolve(); return suspended.promise; }
      return 'another-key';
    },
  });
  const abort = new AbortController();
  const first = service.create({ ...input, signal: abort.signal });
  await started.promise;
  await assert.rejects(service.create(input), { code: 'ALREADY_EXISTS' });
  await assert.rejects(service.remove(input), { code: 'FAILED_PRECONDITION' });
  const other = { ...input, accountName: 'second', phoneNumber: '+15555550124' };
  await service.create(other);
  abort.abort();
  suspended.resolve('discarded-key');
  await assert.rejects(first, { code: 'CANCELLED' });
  assert.deepEqual(await readdir(directory), ['second.session']);
  await service.create({ ...other, accountName: 'work' });
});

test('inactive deletion shares concurrent requests and reserves its name while transferring channels', async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const counts = { queuedCount: 2, coveredCount: 3, needsInviteCount: 1 };
  const prepareRemoval = t.mock.fn();
  const removeData = t.mock.fn(async (accountName, remaining) => {
    assert.equal(accountName, 'work');
    assert.deepEqual(remaining, ['other']);
    entered.resolve();
    await resume.promise;
    return counts;
  });
  const { directory, service } = await fixture(t, { prepareRemoval, removeData });
  await Promise.all(['work', 'other'].map(name => writeFile(join(directory, name + sessionSuffix), name)));
  const selected = await select(directory);
  const first = service.remove(selected);
  const second = service.remove(selected);
  await entered.promise;
  try {
    await assert.rejects(service.remove({ ...selected, expectedRevision: 'x'.repeat(43) }), { code: 'ABORTED' });
    assert.deepEqual(await listAccountNames(directory), ['other']);
    assert.deepEqual((await listAccountNames(directory, 'all')).sort(), ['other', 'work']);
    await assert.rejects(service.create(input), { code: 'FAILED_PRECONDITION' });
    await assert.rejects(service.connect(input), { code: 'FAILED_PRECONDITION' });
    await assert.rejects(service.setParticipation(input), { code: 'FAILED_PRECONDITION' });
    assert.equal((await service.connect({ accountName: 'other' })).accountName, 'other');
  } finally { resume.resolve(); }
  const result = { accountName: 'work', ...counts };
  assert.deepEqual(await Promise.all([first, second]), [result, result]);
  assert.deepEqual(await readdir(directory), ['other.session']);
  assert.equal(prepareRemoval.mock.callCount(), 1);
  assert.equal(removeData.mock.callCount(), 1);
  await assert.rejects(service.remove(selected), { code: 'NOT_FOUND' });
  await assert.rejects(service.remove({ accountName: '../other' }), { code: 'INVALID_ARGUMENT' });
});

test('simultaneous catalog requests share a scan, without reusing an older snapshot after a mutation', async t => {
  const { directory } = await fixture(t);
  await writeFile(join(directory, 'work.session'), 'before');
  const entered = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  let reads = 0;
  const catalog = new SessionCatalog(directory, async (names, active) => {
    if (++reads === 1) {
      entered.resolve();
      await blocked.promise;
    }
    return names.map(accountName => ({ accountName, connected: active.length > 0 }));
  });
  const first = Promise.all(Array.from({ length: 10 }, () => catalog.list([])));
  await entered.promise;
  try {
    await writeFile(join(directory, 'work.session'), 'replacement');
    const [changed, active] = await Promise.all([catalog.list([]), catalog.list([{ accountName: 'work', userId: '1' }])]);
    assert.equal(reads, 3);
    assert.equal(active.sessions[0].connected, true);
    blocked.resolve();
    for (const older of await first) assert.notEqual(older.sessions[0].revision, changed.sessions[0].revision);
  } finally {
    blocked.resolve();
  }
});

test('an earlier confirmation cannot prepare or delete a replacement offline file', async t => {
  const prepareRemoval = t.mock.fn();
  const removeData = t.mock.fn();
  const { directory, service } = await fixture(t, { prepareRemoval, removeData });
  const path = join(directory, 'work.session');
  const catalog = new SessionCatalog(directory, async names => names.map(accountName => ({ accountName, connected: false })));
  await writeFile(path, 'first');
  const { sessions: [first] } = await catalog.list([]);
  assert.match(first.revision, /^[\w-]{43}$/);
  assert.deepEqual(Object.keys(first).sort(), ['accountName', 'connected', 'revision']);
  assert.deepEqual((await catalog.list([])).sessions, [first]);
  await assert.rejects(service.remove(input), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(service.remove({ ...input, expectedRevision: 'bad' }), { code: 'INVALID_ARGUMENT' });
  await writeFile(path, 'replacement');
  const { sessions: [replacement] } = await catalog.list([]);
  assert.notEqual(first.revision, replacement.revision);
  await assert.rejects(service.remove({ ...input, expectedRevision: first.revision }), { code: 'ABORTED' });
  assert.equal(prepareRemoval.mock.callCount(), 0);
  assert.equal(removeData.mock.callCount(), 0);
  assert.equal(await readFile(path, 'utf8'), 'replacement');
  await service.remove({ ...input, expectedRevision: replacement.revision });
  assert.equal(removeData.mock.callCount(), 1);
});

test('deletion rechecks the selected revision after acquiring the lock', async t => {
  const removeData = t.mock.fn();
  const { directory, service } = await fixture(t, {
    prepareRemoval() {},
    async withRemovalLock(_key, operation) {
      await writeFile(join(directory, 'work.session'), 'replacement');
      return operation(() => {});
    },
    removeData,
  });
  await writeFile(join(directory, 'work.session'), 'original');
  await assert.rejects(service.remove(await select(directory)), { code: 'ABORTED' });
  assert.equal(removeData.mock.callCount(), 0);
  assert.equal(await readFile(join(directory, 'work.session'), 'utf8'), 'replacement');
});

test('in-flight connects and connected sessions keep their original key and assignments', async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const removeData = t.mock.fn();
  const { directory, service } = await fixture(t, {
    connect: async () => { entered.resolve(); await resume.promise; },
    prepareRemoval() { throw Object.assign(new Error(), { code: 'FAILED_PRECONDITION' }); },
    removeData,
  });
  await writeFile(join(directory, 'work.session'), 'original');
  const selected = await select(directory);
  const connecting = service.connect(input);
  await entered.promise;
  await assert.rejects(service.remove(selected), { code: 'FAILED_PRECONDITION' });
  resume.resolve();
  await connecting;
  await assert.rejects(service.remove(selected), { code: 'FAILED_PRECONDITION' });
  assert.equal(await readFile(join(directory, 'work.session'), 'utf8'), 'original');
  assert.deepEqual(await readdir(directory), ['work.session']);
  assert.equal(removeData.mock.callCount(), 0);
});

test('interrupted removal recovers before restore and preserves a separately installed replacement key', async t => {
  const { directory, service } = await fixture(t, {
    prepareRemoval() {},
    removeData() { throw new Error('database connection lost'); },
  });
  await writeFile(join(directory, 'work.session'), 'old');
  await assert.rejects(service.remove(await select(directory)), /database connection lost/);
  assert.deepEqual(await listAccountNames(directory), []);
  assert.equal(await readFile(join(directory, 'work' + removingSessionSuffix), 'utf8'), 'old');
  await assert.rejects(service.connect(input), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(service.create(input), { code: 'FAILED_PRECONDITION' });
  await writeFile(join(directory, 'work.session'), 'replacement');
  assert.deepEqual(await listAccountNames(directory), []);
  const removeData = t.mock.fn(async () => ({}));
  const restarted = createSessionService({ directory, prepareRemoval() {}, removeData });
  await restarted.recoverRemovals();
  await restarted.recoverRemovals();
  assert.deepEqual(removeData.mock.calls.map(call => call.arguments), [['work', []]]);
  assert.deepEqual(await readdir(directory), ['work.session']);
  assert.equal(await readFile(join(directory, 'work.session'), 'utf8'), 'replacement');
});

test('saved keys survive temporary monitor failure, conflicting identities are rolled back', async t => {
  const { directory, service, connect } = await fixture(t);
  connect.mock.mockImplementationOnce(async () => { throw Object.assign(new Error(), { code: 'UNAVAILABLE' }); });
  await assert.rejects(service.create(input), { code: 'UNAVAILABLE' });
  await service.connect({ accountName: 'work' });
  connect.mock.mockImplementationOnce(async () => { throw Object.assign(new Error(), { code: 'ALREADY_EXISTS' }); });
  await assert.rejects(service.create({ ...input, accountName: 'other' }), { code: 'ALREADY_EXISTS' });
  assert.deepEqual(await readdir(directory), ['work.session']);
});

test('two server starts load the same private gRPC token', async t => {
  const { directory } = await fixture(t);
  const tokens = await Promise.all([grpcToken(directory), grpcToken(directory)]);
  assert.match(tokens[0], /^[A-Za-z0-9_-]{43}$/);
  assert.equal(tokens[0], tokens[1]);
  assert.equal(await grpcToken(directory), tokens[0]);
});

test('a session scan respects the configured parallelism and visits every offline file', async t => {
  const { directory } = await fixture(t);
  const names = ['one', 'two', 'three', 'four', 'five'];
  await Promise.all(names.map(name => writeFile(join(directory, name + '.session'), 'saved')));
  const original = fs.lstat;
  let active = 0, peak = 0;
  const stat = t.mock.method(fs, 'lstat', async (...args) => {
    peak = Math.max(peak, ++active);
    try { return await original(...args); } finally { active--; }
  });
  syncBuiltinESMExports();
  try {
    const catalog = new SessionCatalog(directory, async rows => rows.map(accountName => ({ accountName, connected: false })), 2);
    const result = await catalog.list([]);
    assert.deepEqual(result.sessions.map(row => row.accountName).sort(), names.sort());
    assert.equal(peak, 2);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('offline scans prefer removal markers and cover every file across multiple batches', async t => {
  const { directory } = await fixture(t);
  const names = Array.from({ length: 41 }, (_, i) => 'offline' + i);
  await Promise.all(names.map(name => writeFile(join(directory, name + '.session'), 'saved')));
  await writeFile(join(directory, 'offline0.session.removing'), 'pending');
  const catalog = new SessionCatalog(directory, async rows => rows.map(accountName => ({ accountName, connected: false })));
  const pending = await sessionFiles(directory, 'offline0').snapshot(true);
  const result = await catalog.list([]);
  assert.deepEqual(result.sessions.map(row => row.accountName).sort(), names.sort());
  assert.equal(result.sessions.find(row => row.accountName === 'offline0').revision, pending.revision);
  assert.deepEqual(await catalog.list([]), result);
});
