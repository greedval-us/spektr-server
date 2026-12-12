import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createMembershipDetailsStore } from '../src/modules/sessions/infrastructure/postgres/membership-details.js';
import { createMembershipService } from '../src/modules/sessions/memberships.js';
import { readMembershipDetails } from '../src/modules/sessions/infrastructure/telegram/membership-details.js';

const membership = { chatId: '-10039', username: 'musicclub', title: 'Music Club', kind: 'group' };

test('a full channel card resolves the selected peer and only returns its public metadata', async () => {
  const client = { getInputEntity(peer) {
    assert.equal(utils.getPeerId(peer), membership.chatId);
    return new Api.InputPeerChannel({ channelId: 39n, accessHash: 12n });
  } };
  const invoke = async request => {
    assert.ok(request instanceof Api.channels.GetFullChannel);
    assert.equal(String(request.channel.channelId), '39');
    return {
      fullChat: new Api.ChannelFull({ id: 39n, about: 'Live music', participantsCount: 11,
        exportedInvite: new Api.ChatInviteExported({ link: 'private-invitation' }) }),
      users: [new Api.User({ id: 7n, phone: 'private-number' })],
      chats: [new Api.Channel({ id: 41n, title: 'Linked channel' }),
        new Api.Channel({ id: 39n, title: membership.title, username: membership.username,
          forum: true, verified: true, megagroup: true, adminRights: new Api.ChatAdminRights({}) })],
    };
  };
  assert.deepEqual(await readMembershipDetails(client, invoke, membership.chatId), {
    membership, description: 'Live music', participantCount: 11, role: 'admin', forum: true, verified: true,
  });
});

test('basic group details preserve known empty values and omit a hidden participant count', async () => {
  const entity = new Api.Chat({ id: 22n, title: 'Friends', creator: true });
  const result = { fullChat: new Api.ChatFull({ id: 22n, about: '' }), chats: [entity] };
  const invoke = async request => {
    assert.ok(request instanceof Api.messages.GetFullChat);
    assert.equal(String(request.chatId), '22');
    return result;
  };
  const expected = { membership: { chatId: '-22', username: '', title: 'Friends', kind: 'group' },
    description: '', role: 'owner', forum: false, verified: false };
  assert.deepEqual(await readMembershipDetails({}, invoke, '-22'), expected);
  entity.participantsCount = 0;
  assert.deepEqual(await readMembershipDetails({}, invoke, '-22'), { ...expected, participantCount: 0 });
  entity.left = true;
  await assert.rejects(readMembershipDetails({}, invoke, '-22'));
});

test('a selected membership is checked before Telegram, survives outages, and is isolated across account changes', async () => {
  let active = { accountName: 'alpha', userId: '11' };
  const cached = { membership, updatedAt: '2026-01-02T12:00:00.000Z' };
  let fetches = 0;
  let fetch;
  const monitor = {
    connectedSessions: () => active ? [active] : [],
    targetAccount: () => ({ getMembershipDetails() { ++fetches; return fetch(); } }),
  };
  let writes = 0;
  const detailsStore = {
    async read(accountName, chatId, userId) {
      if (accountName !== 'alpha' || chatId !== membership.chatId || userId && userId !== '11') {
        throw Object.assign(new Error(), { code: 'NOT_FOUND' });
      }
      return cached;
    },
    async save(_account, _user, details) { writes++; return { ...cached, ...details }; },
  };
  let now = 1;
  const service = createMembershipService({ monitor, detailsStore, now: () => now });
  const get = (chatId = membership.chatId) => service.get({ accountName: 'alpha', chatId });
  await assert.rejects(get('-58'), { code: 'NOT_FOUND' });
  assert.equal(fetches, 0);

  const wait = Promise.withResolvers();
  fetch = () => wait.promise;
  const first = get();
  const second = get();
  const full = { membership, description: 'Current' };
  wait.resolve(full);
  for (const response of await Promise.all([first, second])) assert.deepEqual(response, { ...cached, ...full, source: 'live' });
  assert.equal(fetches, 1);
  assert.equal(writes, 1);

  fetch = () => { throw Object.assign(new Error(), { retryAfterSeconds: 2 }); };
  assert.deepEqual(await get(), { ...cached, source: 'cached' });
  assert.deepEqual(await get(), { ...cached, source: 'cached' });
  active = null;
  assert.deepEqual(await get(), { ...cached, source: 'cached' });
  assert.equal(fetches, 2);

  now += 3000;
  active = { accountName: 'alpha', userId: '11' };
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  fetch = () => { started.resolve(); return delayed.promise; };
  const stale = get();
  await started.promise;
  active = { accountName: 'alpha', userId: '12' };
  delayed.resolve(full);
  await assert.rejects(stale, { code: 'ABORTED' });
  assert.equal(writes, 1);
  await assert.rejects(get(), { code: 'NOT_FOUND' });
  await service.stop();
});

test('membership details reject a malformed chat ID or account before querying', async () => {
  const store = createMembershipDetailsStore({});
  for (const id of ['-0', '11', '', '-9223372036854775809', '12x']) {
    await assert.rejects(store.read('alpha', id), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(store.read('../foo', '-22'), { code: 'INVALID_ARGUMENT' });
});
