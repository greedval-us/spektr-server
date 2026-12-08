import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSessionService } from '../src/sessions/service.js';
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

test('create activates the stored session immediately and connect works on an existing file', async t => {
  const { service, directory, authorize, connect } = await fixture(t);
  const created = await service.create(input);
  assert.deepEqual(created, { accountName: 'work', userId: '9007199254740993' });
  assert.deepEqual(await service.connect({ accountName: 'work' }), created);
  assert.equal(await readFile(join(directory, 'work.session'), 'utf8'), 'key-+15555550123');
  assert.equal(connect.mock.calls[1].arguments[0].session, 'key-+15555550123');
  await assert.rejects(service.create(input), { code: 'ALREADY_EXISTS' });
  assert.equal(authorize.mock.callCount(), 1);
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
  const other = { ...input, accountName: 'second', phoneNumber: '+15555550124' };
  await service.create(other);
  abort.abort();
  suspended.resolve('discarded-key');
  await assert.rejects(first, { code: 'CANCELLED' });
  assert.deepEqual(await readdir(directory), ['second.session']);
  await service.create({ ...other, accountName: 'work' });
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
