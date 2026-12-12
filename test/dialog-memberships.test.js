import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, TelegramClient, utils } from 'teleproto';
import { hasDialogMembership, readDialogMemberships } from '../src/telegram/dialog-membership.js';

test('a single membership check stops the iterator at the first verified chat', async () => {
  let closed = false;
  const client = {
    async *iterDialogs(options) {
      assert.deepEqual(options, { ignoreMigrated: true, includeCommunities: true });
      try {
        yield { entity: new Api.User({ id: 21n }) };
        yield { entity: new Api.Chat({ id: 21n }) };
        assert.fail('a verified match does not require another page');
      } finally {
        closed = true;
      }
    },
  };
  assert.equal(await hasDialogMembership(client, () => {}, '-21'), true);
  assert.equal(closed, true);
});

test('absence requires a complete scan and propagates a wait or a lost account', async () => {
  let wait = false;
  const client = {
    async *iterDialogs() {
      yield { entity: new Api.Chat({ id: 21n, left: true }) };
      yield { entity: new Api.Channel({ id: 21n }) };
      if (wait) throw Object.assign(new Error(), { errorMessage: 'FLOOD_WAIT_300' });
    },
  };
  assert.equal(await hasDialogMembership(client, () => {}, '-21'), false);
  wait = true;
  await assert.rejects(hasDialogMembership(client, () => {}, '-21'), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 300 });
  let active = true;
  await assert.rejects(hasDialogMembership(client, () => {
    if (!active) throw new Error('disconnected');
    active = false;
  }, '-10021'), { code: 'UNAVAILABLE' });
});

test('reads all dialog pages including archived groups and channels with no public username', async () => {
  const group = new Api.Chat({ id: 21n, title: 'Existing group' });
  const users = Array.from({ length: 99 }, (_, i) => new Api.User({ id: BigInt(i + 1), accessHash: 1n }));
  const archived = new Api.Channel({ id: 30n, title: 'Private archive', broadcast: true, accessHash: 1n });
  const forum = new Api.Channel({ id: 31n, title: 'Forum', megagroup: true, forum: true, accessHash: 1n,
    usernames: [new Api.Username({ active: true, username: 'forumname' })] });
  const communityChannel = new Api.Channel({ id: 35n, title: 'Community channel', broadcast: true, accessHash: 1n });
  const community = new Api.Community({ id: 36n, title: 'Container', accessHash: 1n });
  const secondPage = [group, archived, forum, communityChannel, community,
    new Api.Chat({ id: 22n, title: 'Migrated', migratedTo: new Api.InputChannel({ channelId: 31n, accessHash: 1n }) }),
    new Api.Chat({ id: 23n, title: 'Disabled', deactivated: true }),
    new Api.Channel({ id: 32n, broadcast: true, left: true, accessHash: 1n }),
    new Api.ChannelForbidden({ id: 33n, accessHash: 1n }),
    new Api.Channel({ id: 34n, monoforum: true, accessHash: 1n }),
  ];
  let calls = 0;
  const client = {
    iterDialogs: TelegramClient.prototype.iterDialogs,
    async invoke(request) {
      assert.ok(request instanceof Api.messages.GetDialogs);
      assert.equal(request.folderId, undefined);
      assert.equal(request.limit, 100);
      calls++;
      const first = calls === 1;
      assert.equal(request.offsetId, first ? 0 : 100);
      const entities = first ? [group, ...users] : secondPage;
      const Response = first ? Api.messages.DialogsSlice : Api.messages.Dialogs;
      return new Response({
        count: 100 + secondPage.length, users: first ? users : [], chats: first ? [group] : secondPage, messages: [],
        dialogs: entities.map((entity, i) => {
          if (entity === communityChannel || entity === community) return new Api.DialogCommunity({ communityId: entity.id });
          return new Api.Dialog({ peer: utils.getPeer(entity), topMessage: i + 1, folderId: entity === archived ? 1 : undefined });
        }),
      });
    },
  };
  assert.deepEqual(await readDialogMemberships(client, () => {}), [
    { chatId: '-21', title: 'Existing group', username: '', kind: 'group' },
    { chatId: '-10030', title: 'Private archive', username: '', kind: 'channel' },
    { chatId: '-10031', title: 'Forum', username: 'forumname', kind: 'group' },
    { chatId: '-10035', title: 'Community channel', username: '', kind: 'channel' },
  ]);
  assert.equal(calls, 2);
});

test('a partial dialog scan rejects the whole list and preserves the Telegram wait', async () => {
  const client = {
    async *iterDialogs() {
      yield { entity: new Api.Chat({ id: 88n, title: 'Temporary' }) };
      throw Object.assign(new Error('private detail'), { errorMessage: 'FLOOD_WAIT_300' });
    },
  };
  await assert.rejects(readDialogMemberships(client, () => {}), error => {
    assert.equal(error.code, 'RESOURCE_EXHAUSTED');
    assert.equal(error.retryAfterSeconds, 300);
    assert.doesNotMatch(error.message, /private detail/);
    return true;
  });
});
