import test from 'node:test';
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';
import { ConversationAvatars } from '../src/modules/matches/infrastructure/telegram/conversation-avatars.ts';

const group = new Api.Channel({ id: 12n, accessHash: 66n, megagroup: true });
const chatId = utils.getPeerId(group);
function message(sender) {
  return { id: 55, sender };
}

test('avatar cache is scoped to the Telegram session and group, including minimal users', async () => {
  const avatars = new ConversationAvatars();
  const user = new Api.User({ id: 7n, min: true, photo: new Api.UserProfilePhoto({ photoId: 96n, dcId: 4 }) });
  const calls = [];
  const client = { async downloadFile(location, options) {
    calls.push({ location, options });
    return Buffer.from('jpeg');
  } };
  const key = avatars.register(client, group, message(user), '7');
  assert.equal(key, '7/96');
  assert.equal(await avatars.read({}, chatId, key), '');
  assert.equal(await avatars.read(client, '-99', key), '');
  const read = () => avatars.read(client, chatId, key);
  assert.deepEqual(await Promise.all([read(), read()]), ['anBlZw==', 'anBlZw==']);
  avatars.register(client, group, message(user), '7');
  await read();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].location.peer instanceof Api.InputPeerUserFromMessage);
  assert.equal(calls[0].options.dcId, 4);
  user.photo.photoId = 97n;
  assert.notEqual(avatars.register(client, group, message(user), '7'), key);
});

test('channel posts use chat photos and missing images do not trigger downloads', async () => {
  const avatars = new ConversationAvatars();
  const channel = new Api.Channel({ id: 6n, accessHash: 1n, photo: new Api.ChatPhoto({ photoId: 9n, dcId: 2 }) });
  const client = { async downloadFile(location) {
    assert.ok(location.peer instanceof Api.InputPeerChannel);
    return Buffer.from('jpeg');
  } };
  const id = utils.getPeerId(channel);
  const key = avatars.register(client, channel, { post: true }, id);
  assert.equal(await avatars.read(client, id, key), 'anBlZw==');
  assert.equal(avatars.register(client, group, message(new Api.User({ id: 1n })), '1'), '');
});

test('verified missing photos expire and a new photo replaces the negative result immediately', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const avatars = new ConversationAvatars();
  const client = {};
  const user = new Api.User({ id: 7n, accessHash: 1n });
  const load = t.mock.fn(async () => []);
  const resolve = () => avatars.resolve(client, chatId, '7', 55, load);
  avatars.register(client, group, message(user), '7');
  assert.equal(await resolve(), '');
  assert.equal(load.mock.callCount(), 0);
  t.mock.timers.tick(60000);
  await resolve();
  assert.equal(load.mock.callCount(), 1);
  avatars.register(client, group, message(user), '7');
  user.photo = new Api.UserProfilePhoto({ photoId: 99n, dcId: 2 });
  avatars.register(client, group, message(user), '7');
  assert.equal(await resolve(), '7/99');
  assert.equal(load.mock.callCount(), 1);
});
