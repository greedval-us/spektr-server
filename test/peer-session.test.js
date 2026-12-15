import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { PeerSession } from '../src/modules/sessions/infrastructure/telegram/peer-session.ts';
import { readMembershipDetails } from '../src/modules/sessions/infrastructure/telegram/membership-details.js';
import { telegramConfig } from '../src/config/telegram.js';

function connection(max = telegramConfig.entityCache.max) {
  const session = new PeerSession('');
  const client = new TelegramClient(session, 42, 'x'.repeat(32), { baseLogger: new Logger('none'), entityCache: { max } });
  session.attach(client);
  // Mirror the two callbacks made for each response by Teleproto.
  const receive = result => { session.processEntities(result); client.entityCache.add(result); };
  return { client, session, receive };
}

const channel = (id, accessHash) => new Api.Channel({ id, accessHash, megagroup: true, title: 'Group' });

test('a long session keeps bounded user and chat indexes without a second contact directory', async () => {
  const { client, session, receive } = connection();
  const max = telegramConfig.entityCache.max;
  for (let index = 1; index <= max * 2; index++) {
    const id = BigInt(index);
    receive({ users: [new Api.User({ id, accessHash: 9n, username: 'person', phone: '1234' })],
      chats: [channel(id, 8n)] });
  }
  assert.equal(client.entityCache.size, max * 2);
  assert.equal(client.entityCache.has('-1001'), false);
  assert.equal(session.getEntityRowsById('-1001'), undefined);
  assert.equal(session.getEntityRowsByUsername('person'), undefined);
  assert.equal(session.getEntityRowsByPhone('1234'), undefined);
  const peer = new Api.PeerChannel({ channelId: BigInt(max * 2) });
  assert.equal(String((await client.getInputEntity(peer)).accessHash), '8');
  await client.destroy();
  assert.equal(client.entityCache.size, 0);
  session.processEntities({ chat: channel(1n, 7n) });
  assert.equal(client.entityCache.size, 0);
});

test('peers are isolated by connection, refreshed in place and retained by recent access', async t => {
  const a = connection(2), b = connection(2);
  t.after(() => Promise.all([a.client.destroy(), b.client.destroy()]));
  assert.throws(() => a.session.attach(b.client));
  const peer = new Api.PeerChannel({ channelId: 21n });
  a.receive({ chat: channel(21n, 9n) });
  a.receive({ channel: channel(22n, 10n) });
  b.receive({ chats: [channel(21n, 12n)] });
  const hash = async client => String((await client.getInputEntity(peer)).accessHash);
  assert.equal(await hash(a.client), '9');
  a.receive({ chats: [channel(23n, 11n)] });
  assert.equal(a.client.entityCache.has('-10022'), false);
  a.receive({ chats: [Object.assign(channel(21n, 999n), { min: true })] });
  assert.equal(await hash(a.client), '9');
  a.receive({ chats: [channel(21n, 13n)] });
  assert.equal(await hash(a.client), '13');
  assert.equal(await hash(b.client), '12');
});

test('a rejected channel reference evicts only the failed hash and never retries the card automatically', async t => {
  const { client, receive } = connection();
  t.after(() => client.destroy());
  const original = channel(33n, 20n);
  const id = utils.getPeerId(original);
  receive({ chats: [original] });
  const reject = t.mock.fn(async () => { throw { errorMessage: 'CHANNEL_INVALID' }; });
  await assert.rejects(readMembershipDetails(client, reject, id));
  assert.equal(reject.mock.callCount(), 1);
  assert.equal(client.entityCache.has(id), false);
  receive({ chats: [original] });
  await assert.rejects(readMembershipDetails(client, async () => {
    receive({ chats: [channel(33n, 21n)] });
    throw { errorMessage: 'CHANNEL_INVALID' };
  }, id));
  assert.equal(String(client.entityCache.get(id).accessHash), '21');
  await assert.rejects(readMembershipDetails(client, async () => { throw { errorMessage: 'FLOOD_WAIT_10' }; }, id),
    { code: 'RESOURCE_EXHAUSTED' });
  assert.equal(client.entityCache.has(id), true);
});

test('membership details never request metadata using a different resolved channel', async t => {
  const invoke = t.mock.fn();
  const client = { getInputEntity: async () => new Api.InputPeerChannel({ channelId: 77n, accessHash: 4n }) };
  await assert.rejects(readMembershipDetails(client, invoke, '-10033'));
  assert.equal(invoke.mock.callCount(), 0);
});
