import test from 'node:test';
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { Conversation } from '../src/modules/matches/application/conversation.ts';
import { conversationAuthor } from '../src/modules/matches/infrastructure/telegram/conversation-author.ts';
import { ConversationHistory } from '../src/modules/matches/infrastructure/telegram/conversation-history.ts';

const chat = new Api.Channel({ title: 'Linked group', id: 333n, accessHash: 1n, megagroup: true, date: 1 });
const peerId = utils.getPeer(chat);
const origin = { account: 'source', userId: '50', chatId: utils.getPeerId(chat), anchor: 12, root: 5 };
const message = (id, extra = {}) => new Api.Message({ id, date: 40, message: 'text', peerId, ...extra });

test('a missing, protected or wrong-chat anchor cannot open unrelated history or trigger a post read', async () => {
  for (const rows of [[], [message(11), message(13)], [new Api.MessageEmpty({ id: 12 })],
    [message(12, { noforwards: true })], [message(12, { peerId: new Api.PeerChat({ chatId: 1n }) })]]) {
    let reads = 0;
    const client = { getEntity: () => chat, getMessages: () => { reads++; return rows; } };
    const history = new ConversationHistory(() => client);
    await assert.rejects(history.page(origin, 0, false, false), { code: 'NOT_FOUND' });
    assert.equal(reads, 1);
    await assert.rejects(history.page(origin, 0, false, true), { code: 'NOT_FOUND' });
    const page = await history.page(origin, 12, false, true);
    assert.deepEqual(page.items.map(item => item.id), rows.length === 2 ? [11] : []);
  }
});

test('deleted and inaccessible chats stop before requesting messages', async () => {
  for (const entity of [undefined, new Api.ChannelForbidden({ id: chat.id }),
    new Api.Chat({ id: 2n, deactivated: true })]) {
    const history = new ConversationHistory(() => ({
      getEntity: () => entity, getMessages: () => assert.fail('unexpected history request'),
    }));
    await assert.rejects(history.page({ ...origin, chatId: entity ? utils.getPeerId(entity) : origin.chatId },
      0, false, false), { code: 'PERMISSION_DENIED' });
  }
});

test('maps Telegram lookup failures without exposing peer details or misclassifying network errors', async () => {
  for (const [errorMessage, code] of [['CHANNEL_PRIVATE', 'PERMISSION_DENIED'], ['CHANNEL_INVALID', 'PERMISSION_DENIED'],
    ['PEER_ID_INVALID', 'PERMISSION_DENIED'], ['MSG_ID_INVALID', 'NOT_FOUND'], ['TOPIC_ID_INVALID', 'NOT_FOUND']]) {
    const client = { getEntity: () => chat, getMessages() { throw { errorMessage }; } };
    const history = new ConversationHistory(() => client);
    await assert.rejects(history.page(origin, 0, false, false), { code, message: code });
  }
  const history = new ConversationHistory(() => ({
    getEntity() { throw Error('Could not find the input entity for private details'); },
  }));
  await assert.rejects(history.page(origin, 0, false, false), { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED' });
});

test('interactive conversation shares only concurrent reads and recovers after a failed page or missing post', async () => {
  let pages = 0;
  const priorities = [];
  const client = {
    withDispatchCheck(check, run, priority) { priorities.push(priority); check(); return run(); },
    getEntity: () => chat,
    async getMessages(_, options) {
      if (options.ids) throw Error('original unavailable');
      if (!pages++) throw Error('timeout');
      return [message(12)];
    },
  };
  const history = new ConversationHistory(() => client);
  const read = () => history.page(origin, 0, false, false);
  await assert.rejects(Promise.all([read(), read()]), /timeout/);
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first, second);
  assert.equal(first.items[0].id, 12);
  assert.equal(first.post, undefined);
  assert.equal(pages, 2);
  await read();
  assert.deepEqual(priorities, ['interactive', 'interactive', 'interactive']);
});

test('avatar lookup batches same-chat IDs per connection and checks each returned author independently', async () => {
  const calls = [];
  function createClient(account) {
    return {
      getEntity: () => chat,
      getMessages(_, { ids }) {
        calls.push([account, ids]);
        return ids.toReversed().map(id => {
          const user = new Api.User({ id: BigInt(id), accessHash: 1n,
            photo: new Api.UserProfilePhoto({ photoId: BigInt(100 + id), dcId: 2 }) });
          const row = message(id, { fromId: utils.getPeer(user), noforwards: id === 14 });
          row._finishInit({}, new Map([[String(id), user]]));
          return row;
        });
      },
      downloadFile: () => Buffer.from('image'),
    };
  }
  const clients = { a: createClient('a'), b: createClient('b') };
  const history = new ConversationHistory(account => clients[account]);
  const read = (anchor, account = 'a', avatarSender = String(anchor)) =>
    history.avatar({ ...origin, account, anchor, avatarSender }, avatarSender + '/0');
  const results = await Promise.all([read(12), read(12, 'a', '88'), read(13), read(14), read(15, 'a', '99'), read(12, 'b')]);
  assert.deepEqual(results.map(result => result.avatarKey), ['12/112', '', '13/113', '', '', '12/112']);
  assert.deepEqual(calls, [['a', [12, 13, 14, 15]], ['b', [12]]]);
});

test('formats the actual author, keeping signatures separate from sender identity', () => {
  const user = new Api.User({ id: 83n, firstName: 'Иван', lastName: 'Петров', username: 'ivan_p', verified: true });
  const item = message(15, { fromId: utils.getPeer(user) });
  item._finishInit({}, new Map([['83', user]]));
  assert.deepEqual(conversationAuthor(item), { sender: 'Иван Петров', senderId: '83', username: 'ivan_p',
    senderKind: 'user', verified: true, signature: '' });
  const post = message(16, { post: true, postAuthor: 'Редактор' });
  const author = conversationAuthor(post);
  assert.equal(author.senderId, origin.chatId);
  assert.equal(author.signature, 'Редактор');
  assert.equal(author.sender, '');
  assert.equal(conversationAuthor(message(17)).senderId, '');
});

test('a reply to another group member opens the chat, without a channel post or thread request', async () => {
  for (const group of [new Api.Chat({ id: 123n, title: 'Chat' }), chat]) {
    const peerId = utils.getPeer(group);
    const calls = [];
    const history = new ConversationHistory(() => ({
      getEntity: () => group,
      getMessages: (_, options) => {
        calls.push(options);
        return [message(13, { peerId }), message(12, { peerId,
          replyTo: new Api.MessageReplyHeader({ replyToMsgId: 10 }) }), message(10, { peerId })];
      },
    }));
    const page = await history.page({ ...origin, chatId: utils.getPeerId(group), root: 0 }, 0, false, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].replyTo, undefined);
    assert.equal(page.discussion, false);
    assert.equal(page.post, undefined);
    assert.deepEqual(page.items.map(item => item.id), [10, 12, 13]);
    assert.equal(page.items[1].reply, 10);
  }
});

test('uses stored session, loads discussion root and keeps chat paging separate', async () => {
  const calls = [];
  const history = new ConversationHistory((account, user) => {
    assert.deepEqual([account, user], ['source', '50']);
    return {
      getEntity: peer => {
        assert.equal(utils.getPeerId(peer), origin.chatId);
        return chat;
      },
      getMessages: (_, options) => {
        calls.push(options);
        if (options.ids) return [message(5)];
        return [message(14, { noforwards: true }), message(13), message(12), message(10)];
      },
    };
  });
  const service = new Conversation(async () => origin, history);
  const page = await service.page({ id: '1', account: 'other' });
  assert.equal(calls[0].replyTo, 5);
  assert.equal(calls[0].offsetId, 12);
  assert.equal(page.post.id, 5);
  assert.equal(page.chatTitle, 'Linked group');
  assert.deepEqual(page.items.map(item => item.id), [10, 12, 13]);
  const next = await service.page({ id: '1', cursor: 12, newer: true, wholeChat: true });
  assert.equal(calls.at(-1).reverse, true);
  assert.equal(calls.at(-1).replyTo, undefined);
  assert.deepEqual(next.items.map(item => item.id), [13]);
  assert.equal(next.newest, 14);
  assert.equal(next.chatTitle, page.chatTitle);
  await assert.rejects(service.page({ id: '1', cursor: -1 }), { code: 'INVALID_ARGUMENT' });
});

test('feed resolves only the captured sender and reuses the avatar in conversation', async () => {
  const user = new Api.User({ id: 83n, accessHash: 1n, firstName: 'Иван',
    photo: new Api.UserProfilePhoto({ photoId: 111n, dcId: 2 }) });
  const item = message(12, { fromId: utils.getPeer(user) });
  item._finishInit({}, new Map([['83', user]]));
  let reads = 0;
  let downloads = 0;
  const client = {
    getEntity: () => chat,
    getMessages: (_, options) => {
      assert.deepEqual(options.ids, [origin.anchor]);
      reads++;
      return [item];
    },
    downloadFile: () => { downloads++; return Buffer.from('image'); },
  };
  const history = new ConversationHistory(() => client);
  const row = { ...origin, avatarSender: '83' };
  await assert.rejects(history.avatar(row, '99/0'), { code: 'INVALID_ARGUMENT' });
  const results = await Promise.all([history.avatar(row, '83/0'), history.avatar(row, '83/0')]);
  assert.equal(results[0].avatarKey, '83/111');
  assert.equal(results[0].base64, 'aW1hZ2U=');
  assert.deepEqual(await history.avatar(row, '83/111'), results[0]);
  assert.deepEqual(await history.avatar(row, '83/0'), results[0]);
  assert.equal(reads, 1);
  assert.equal(downloads, 1);
});

test('loads photo previews and rejects oversized documents before downloading', async () => {
  const thumb = new Api.PhotoSize({ w: 640, h: 480, size: 123, type: 'x' });
  const photo = new Api.MessageMediaPhoto({ photo: new Api.Photo({ sizes: [thumb] }) });
  const file = new Api.MessageMediaDocument({ document: new Api.Document({
    size: 4000000n, attributes: [new Api.DocumentAttributeFilename({ fileName: 'notes.txt' })],
  }) });
  const history = new ConversationHistory(() => ({
    getEntity: () => chat,
    getMessages: (_, { ids: [id] }) => [message(id, { media: id === 12 ? photo : file })],
    downloadMedia: (_, options) => {
      assert.equal(options.thumb, thumb);
      return Buffer.from('photo');
    },
  }));
  assert.deepEqual(await history.attachment(origin, 12, true), { base64: 'cGhvdG8=' });
  await assert.rejects(history.attachment(origin, 11, false), { code: 'INVALID_ARGUMENT' });
});

test('rejects missing identity and attachments from another chat', async () => {
  const history = new ConversationHistory(() => ({
    getEntity: () => chat,
    getMessages: () => [message(12, { peerId: new Api.PeerChat({ chatId: 10n }) })],
  }));
  await assert.rejects(new Conversation(async () => ({ ...origin, userId: '' }), history)
    .page({ id: '1' }), { code: 'NOT_FOUND' });
  await assert.rejects(history.attachment(origin, 12, true), { code: 'NOT_FOUND' });
});

test('a discussion page containing its own root needs no extra ID lookup', async () => {
  for (const noforwards of [true, false]) {
    const calls = [];
    const client = { getEntity: () => chat, getMessages(_, options) {
      calls.push(options);
      return [message(12), message(5, { noforwards })];
    } };
    const page = await new ConversationHistory(() => client).page(origin, 0, false, false);
    assert.equal(calls.length, 1);
    assert.equal(page.post?.id, noforwards ? undefined : 5);
  }
});
