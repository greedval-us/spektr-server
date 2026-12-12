import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, TelegramClient } from 'teleproto';
import { FloodWaitError, RPCMessageToError } from 'teleproto/errors';
import { BinaryReader } from 'teleproto/extensions';
import { createTelegramMonitor } from '../src/telegram/client.js';
import { createTargetMembership } from '../src/modules/targets/infrastructure/telegram/targets.js';

const username = { kind: 'username', value: 'publicgroup' };
const invite = { kind: 'invite_hash', value: 'A_b-C' };
const id = 7612345n;
const chatId = '-1007612345';

function resolved(fields = {}) {
  return new Api.contacts.ResolvedPeer({
    peer: new Api.PeerChannel({ channelId: id }),
    chats: [new Api.Channel({ id, accessHash: 123n, megagroup: true, ...fields })],
    users: [],
  });
}

function rpcError(errorMessage, code = 400) {
  return Object.assign(new Error('sensitive RPC detail'), { code, errorMessage });
}

test('both Telegram join methods wait for admission after resolving the target', async () => {
  let alreadyJoined = false;
  const checks = [];
  const membership = createTargetMembership(request => {
    checks.push(request.className);
    if (request instanceof Api.contacts.ResolveUsername) return resolved({ left: !alreadyJoined });
    if (request instanceof Api.messages.CheckChatInvite) return new Api.ChatInvite({ requestNeeded: true });
    throw new Error('Unexpected submission before admission');
  });
  const refused = async () => false;
  assert.deepEqual(await membership.join(username, refused), { status: 'deferred' });
  assert.deepEqual(await membership.join(invite, refused), { status: 'deferred' });
  alreadyJoined = true;
  assert.deepEqual(await membership.join(username, () => { throw new Error('Existing member used admission'); }),
    { status: 'joined', chatId, alreadyMember: true });
  assert.deepEqual(checks, ['contacts.ResolveUsername', 'messages.CheckChatInvite', 'contacts.ResolveUsername']);
});

test('a public group is checked live and joined once; an existing member sends no join', async () => {
  let joined = false;
  let submits = 0;
  const membership = createTargetMembership(async request => {
    if (request instanceof Api.contacts.ResolveUsername) {
      assert.equal(request.username, username.value);
      return resolved({ left: !joined });
    }
    assert.ok(request instanceof Api.channels.JoinChannel);
    assert.equal(request.channel.channelId, id);
    assert.equal(request.channel.accessHash, 123n);
    joined = true;
    submits++;
    return new Api.UpdatesTooLong();
  });
  assert.deepEqual(await membership.inspect(username), { status: 'not_joined', chatId });
  await assert.rejects(membership.join({ ...username, chatId: '-10098765' }), { code: 'FAILED_PRECONDITION' });
  assert.deepEqual(await membership.join(username), { status: 'joined', chatId });
  assert.deepEqual(await membership.join(username), { status: 'joined', chatId, alreadyMember: true });
  assert.equal(submits, 1);
});

test('public lookup matches channel IDs decoded independently from the same response', async () => {
  const response = resolved({ title: 'Channel', photo: new Api.ChatPhotoEmpty(), date: 1, left: true });
  const decoded = new BinaryReader(response.getBytes()).tgReadObject();
  assert.notEqual(decoded.chats[0].id, decoded.peer.channelId);
  const membership = createTargetMembership(() => decoded);
  assert.deepEqual(await membership.inspect(username), { status: 'not_joined', chatId });
});

test('public lookup distinguishes an inaccessible channel, a user, and incomplete data', async () => {
  const forbidden = new Api.ChannelForbidden({ id, accessHash: 123n, title: 'Restricted' });
  const publicPeer = new Api.PeerChannel({ channelId: id });
  for (const [peer, expected] of [
    [{ peer: new Api.PeerUser({ userId: 7n }), chats: [] }, { failureReason: 'not_a_group', retryable: false }],
    [{ peer: publicPeer, chats: [forbidden] }, { code: 'PERMISSION_DENIED', retryable: false }],
    [{ peer: publicPeer, chats: [] }, { code: 'UNAVAILABLE', retryable: true }],
    [resolved({ min: true }), { code: 'UNAVAILABLE', retryable: true }],
    [resolved({ accessHash: undefined }), { code: 'UNAVAILABLE', retryable: true }],
  ]) {
    const membership = createTargetMembership(request => {
      assert.ok(request instanceof Api.contacts.ResolveUsername);
      return peer;
    });
    await assert.rejects(membership.join(username), expected);
  }
});

test('private invites preserve the hash and distinguish a pending request from membership', async () => {
  let approved = false;
  const membership = createTargetMembership(async request => {
    assert.equal(request.hash, invite.value);
    if (request instanceof Api.messages.CheckChatInvite) {
      return approved ? new Api.ChatInviteAlready({ chat: new Api.Chat({ id }) }) : new Api.ChatInvite({ requestNeeded: true });
    }
    assert.ok(request instanceof Api.messages.ImportChatInvite);
    throw RPCMessageToError({ errorCode: 400, errorMessage: 'INVITE_REQUEST_SENT' }, request);
  });
  assert.deepEqual(await membership.inspect(invite), { status: 'not_joined', chatId: '' });
  assert.deepEqual(await membership.join(invite), { status: 'awaiting_approval', chatId: '' });
  approved = true;
  assert.deepEqual(await membership.inspect(invite), { status: 'joined', chatId: '-7612345' });
});

test('public join requests use the SDK acknowledgement and report membership only after approval', async () => {
  let approved = false;
  let applications = 0;
  const membership = createTargetMembership(async request => {
    if (request instanceof Api.contacts.ResolveUsername) return resolved({ left: !approved, joinRequest: true });
    assert.ok(request instanceof Api.channels.JoinChannel);
    applications++;
    throw RPCMessageToError({ errorCode: 400, errorMessage: 'INVITE_REQUEST_SENT' }, request);
  });
  assert.deepEqual(await membership.join(username), { status: 'awaiting_approval', chatId });
  assert.deepEqual(await membership.inspect(username), { status: 'not_joined', chatId });
  approved = true;
  assert.deepEqual(await membership.inspect(username), { status: 'joined', chatId });
  assert.equal(applications, 1);
});

test('a priced invite checks membership without charging and allows an already-paid subscription to rejoin', async () => {
  let prepaid = false;
  let imports = 0;
  const membership = createTargetMembership(async request => {
    if (request instanceof Api.messages.CheckChatInvite) {
      return new Api.ChatInvite({
        subscriptionPricing: new Api.StarsSubscriptionPricing({ period: 2592000, amount: 20n }),
        canRefulfillSubscription: prepaid,
      });
    }
    assert.ok(request instanceof Api.messages.ImportChatInvite);
    imports++;
    return { chats: [new Api.Chat({ id })] };
  });
  assert.deepEqual(await membership.inspect(invite), { status: 'not_joined', chatId: '' });
  await assert.rejects(membership.join(invite), { failureReason: 'payment_required', retryable: false });
  assert.equal(imports, 0);
  prepaid = true;
  assert.deepEqual(await membership.join(invite), { status: 'joined', chatId: '-7612345' });
  assert.equal(imports, 1);
});

test('group-specific diagnostics survive lookup and use only a classified Telegram code', async () => {
  for (const [token, code, reason] of [
    ['INVITE_HASH_EXPIRED', 406, 'expired_invite'],
    ['STARS_PAYMENT_REQUIRED', 400, 'payment_required'],
    ['USERS_TOO_MUCH', 400, 'group_full'],
    ['AUTH_KEY_UNREGISTERED', 401, 'session_unauthorized'],
    ['FROZEN_METHOD_INVALID', 420, 'account_frozen'],
  ]) {
    const membership = createTargetMembership(request => {
      throw RPCMessageToError({ errorMessage: token, errorCode: code }, request);
    });
    await assert.rejects(membership.inspect(invite), { failureReason: reason, retryable: false });
  }
  const userLink = createTargetMembership(() => ({ peer: new Api.PeerUser({ userId: 3n }) }));
  await assert.rejects(userLink.inspect(username), { failureReason: 'not_a_group' });
  const untrusted = createTargetMembership(() => { throw new Error('INVITE_REQUEST_SENT secret-hash'); });
  await assert.rejects(untrusted.join(invite), { code: 'UNAVAILABLE', retryable: true, message: 'Telegram group operation failed.' });
});

test('recovers an already-used invite and extracts a single-use invite result', async () => {
  const group = new Api.Chat({ id });
  let imported = false;
  const membership = createTargetMembership(async request => {
    if (request instanceof Api.messages.CheckChatInvite) {
      return imported ? new Api.ChatInviteAlready({ chat: group }) : new Api.ChatInvite({});
    }
    imported = true;
    throw rpcError('USER_ALREADY_PARTICIPANT');
  });
  assert.deepEqual(await membership.join(invite), { status: 'joined', chatId: '-7612345', alreadyMember: true });

  const singleUse = createTargetMembership(request => request instanceof Api.messages.CheckChatInvite
    ? new Api.ChatInvite({}) : { chats: [group] });
  assert.deepEqual(await singleUse.join(invite), { status: 'joined', chatId: '-7612345' });
});

test('classifies Telegram waits, permanent limits, and transport errors without exposing request details', async () => {
  for (const [raw, code, retryable, retryAfterSeconds, accountAtCapacity] of [
    [new FloodWaitError({ capture: '3600', request: new Api.messages.ImportChatInvite({ hash: invite.value }) }), 'RESOURCE_EXHAUSTED', true, 3600],
    [rpcError('FLOOD_WAIT_123', 420), 'RESOURCE_EXHAUSTED', true, 123],
    [rpcError('FLOOD_WAIT_0', 420), 'RESOURCE_EXHAUSTED', true, 0],
    [rpcError('CHANNELS_TOO_MUCH'), 'RESOURCE_EXHAUSTED', false, undefined, true],
    [rpcError('USERS_TOO_MUCH'), 'RESOURCE_EXHAUSTED', false],
    [rpcError('FROZEN_METHOD_INVALID', 420), 'PERMISSION_DENIED', false],
    [rpcError('USER_BANNED_IN_CHANNEL'), 'PERMISSION_DENIED', false],
    [rpcError('INVITE_HASH_EXPIRED'), 'NOT_FOUND', false],
    [rpcError('STARS_PAYMENT_REQUIRED'), 'FAILED_PRECONDITION', false],
    [Object.assign(new Error('sensitive'), { name: 'TimeoutError' }), 'DEADLINE_EXCEEDED', true],
    [new Error('sensitive network error'), 'UNAVAILABLE', true],
  ]) {
    const membership = createTargetMembership(async request => {
      if (request instanceof Api.messages.CheckChatInvite) return new Api.ChatInvite({});
      throw raw;
    });
    await assert.rejects(membership.join(invite), error => {
      assert.equal(error.code, code);
      assert.equal(error.retryable, retryable);
      assert.equal(error.retryAfterSeconds, retryAfterSeconds);
      assert.equal(error.accountAtCapacity, accountAtCapacity);
      assert.doesNotMatch(error.message, /sensitive|A_b-C/);
      return true;
    });
  }
});

test('unspecified flood limits use account backoff and unrepresentable waits pause the account', async () => {
  for (const code of [420, 429]) {
    const membership = createTargetMembership(() => { throw rpcError('UNKNOWN_LIMIT', code); });
    await assert.rejects(membership.inspect(invite), error => {
      assert.equal(error.code, 'RESOURCE_EXHAUSTED');
      assert.equal(error.retryable, true);
      assert.equal(error.retryAfterSeconds, undefined);
      return true;
    });
  }
  for (const raw of [
    rpcError('FLOOD_WAIT_99999999999999999999999', 420),
    new FloodWaitError({ capture: '99999999999999999999999' }),
  ]) {
    const membership = createTargetMembership(() => { throw raw; });
    await assert.rejects(membership.inspect(invite), { code: 'RESOURCE_EXHAUSTED', retryable: false, accountAtCapacity: true });
  }
});

test('operations stay pinned to an online, verified monitor entry', async t => {
  let online = true;
  let invoked = 0;
  t.mock.method(TelegramClient.prototype, 'connect', async function () {
    Object.defineProperty(this, 'connected', { get: () => online });
  });
  t.mock.method(TelegramClient.prototype, 'getMe', async () => new Api.User({ id: 12n }));
  t.mock.method(TelegramClient.prototype, 'invoke', async (request, dcId, options) => {
    assert.equal(dcId, undefined);
    assert.deepEqual(options, { maxRetryCount: 0, floodSleepThreshold: 0, timeout: 10_000 });
    assert.ok(request instanceof Api.contacts.ResolveUsername);
    invoked++;
    return resolved();
  });
  const monitor = createTelegramMonitor({ apiId: 12345, apiHash: 'x'.repeat(32), onMessage() {} });
  try {
    const session = '1' + Buffer.concat([Buffer.from([2, 127, 0, 0, 1, 1, 187]), Buffer.alloc(256, 1)]).toString('base64');
    assert.throws(() => monitor.targetAccount('reader'), { code: 'UNAVAILABLE', retryable: true });
    await monitor.connect({ name: 'reader', session });
    const account = monitor.targetAccount('reader');
    assert.equal(account.userId, '12');
    assert.deepEqual(monitor.connectedSessions(), [{ accountName: 'reader', userId: '12' }]);
    assert.deepEqual(await account.inspect(username), { status: 'joined', chatId });
    online = false;
    assert.deepEqual(monitor.connectedSessions(), []);
    await assert.rejects(account.join(username), { code: 'UNAVAILABLE', retryable: true });
    assert.equal(invoked, 1);
  } finally {
    await monitor.stop();
  }
});
