import test from 'node:test';
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { Conversation } from '../src/modules/matches/application/conversation.ts';
import { conversationAuthor } from '../src/modules/matches/infrastructure/telegram/conversation-author.ts';
import { ConversationHistory } from '../src/modules/matches/infrastructure/telegram/conversation-history.ts';

const chat = new Api.Channel({ id: 333n, accessHash: 1n, megagroup: true, date: 1 });
const peerId = utils.getPeer(chat);
const origin = { account: 'source', userId: '50', chatId: utils.getPeerId(chat), anchor: 12, root: 5 };
const message = (id, extra = {}) => new Api.Message({ id, date: 40, message: 'text', peerId, ...extra });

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
  assert.deepEqual(page.items.map(item => item.id), [10, 12, 13]);
  const next = await service.page({ id: '1', cursor: 12, newer: true, wholeChat: true });
  assert.equal(calls.at(-1).reverse, true);
  assert.equal(calls.at(-1).replyTo, undefined);
  assert.deepEqual(next.items.map(item => item.id), [13]);
  assert.equal(next.newest, 14);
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
