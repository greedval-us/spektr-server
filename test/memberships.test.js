import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { createMembershipDetailsStore } from '../src/modules/sessions/infrastructure/postgres/membership-details.js';

test('membership pages reject invalid accounts, cursors, user IDs and sizes before querying', async () => {
  const store = createMembershipStore({});
  for (const invalid of [
    { accountName: '../a' }, { beforeId: '1' }, { beforeId: '-9223372036854775809' },
    { beforeId: null }, { limit: 101 }, { limit: -1 }, { userId: '0' }, { userId: '1e9' },
    { kind: 'private' }, { capture: 'all' }, { kind: null }, { capture: false },
  ]) {
    await assert.rejects(store.list({ accountName: 'alpha', ...invalid }), { code: 'INVALID_ARGUMENT' });
  }
});

test('identify waits for invalidation only when it has removed another identity’s snapshot', async () => {
  const changes = [];
  const pool = { async query(_sql, [accountName, userId]) {
    return { rows: [{ started_at: 'scan-start', removed: accountName === 'alpha' && userId !== '11' }] };
  } };
  const store = createMembershipStore(pool, { async onMembershipsChanged(accountName) {
    await new Promise(resolve => setImmediate(resolve));
    changes.push(accountName);
  } });
  assert.equal(await store.identify('alpha', '11'), 'scan-start');
  assert.deepEqual(changes, []);
  assert.equal(await store.identify('alpha', '22'), 'scan-start');
  assert.deepEqual(changes, ['alpha']);
});

test('publishing many linkless memberships uses a fixed number of queries', async () => {
  async function count(size) {
    const rows = Array.from({ length: size }, (_, index) => ({
      id: String(index + 1), chat_id: String(-1 - index), status: 'needs_invite',
    }));
    const chats = rows.map(row => ({ chatId: row.chat_id, title: 'Group', username: '', kind: 'group' }));
    let queries = 0;
    const client = {
      on() {}, off() {}, release() {},
      async query(sql) {
        queries++;
        return { rows: /SELECT t\..*FROM telegram_join_targets t/.test(sql) ? rows : [] };
      },
    };
    const store = createMembershipStore({ connect: async () => client });
    assert.equal(await store.replace('reader', '17', chats), true);
    return queries;
  }
  assert.equal(await count(500), await count(1));
});

const databaseUrl = process.env.TEST_DATABASE_URL;

test('a batch of linkless targets respects competing claims, identity and participation', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the batch coverage test',
}, async t => {
  const schema = 'spektr_linkless_' + randomUUID().replaceAll('-', '');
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
  const chats = Array.from({ length: 500 }, (_, i) => ({
    chatId: String(-1 - i), title: 'Group ' + i, username: '', kind: 'group',
  }));
  await pool.query(`INSERT INTO telegram_join_targets (target_kind, target_value, chat_id, status)
    SELECT 'chat_id', id::text, id, 'needs_invite' FROM generate_series(-501, -1) AS peers(id)`);
  await pool.query(`INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
    VALUES ('first', 10, false), ('second', 20, false)`);
  const store = createMembershipStore(pool);
  await store.replace('first', '30', chats); // Account name reused by a different identity.
  await store.replace('other', '20', chats); // Identity already registered under another name.
  assert.equal((await pool.query("SELECT 1 FROM telegram_join_targets WHERE account IS NOT NULL")).rowCount, 0);

  const client = await pool.connect();
  const query = client.query.bind(client);
  let calls = 0;
  const spy = t.mock.method(client, 'query', async (sql, ...args) => {
    calls++;
    if (sql.includes('INSERT INTO telegram_accounts')) {
      // A different publisher wins one of the targets after the candidate scan.
      await pool.query("UPDATE telegram_join_targets SET account='second', status='already_member' WHERE chat_id=-1");
    }
    return query(sql, ...args);
  });
  try {
    await createMembershipStore({ connect: async () => client }).replace('first', '10', chats);
    assert.ok(calls < 15, 'query count must be independent of chat count');
  } finally { spy.mock.restore(); }
  const { rows } = await pool.query(`SELECT account, status, count(*)::int AS n FROM telegram_join_targets
    GROUP BY account, status ORDER BY account`);
  assert.deepEqual(rows, [
    { account: 'first', status: 'already_member', n: 499 },
    { account: 'second', status: 'already_member', n: 1 },
    { account: null, status: 'needs_invite', n: 1 },
  ]);
  assert.equal((await pool.query("SELECT 1 FROM telegram_accounts WHERE accepts_joins")).rowCount, 0);
  await store.replace('late', '40', [{ ...chats[0], chatId: '-501' }]);
  assert.equal((await pool.query("SELECT account FROM telegram_join_targets WHERE chat_id=-501")).rows[0].account, 'late');
});

test('membership snapshots reconcile a complete list atomically, page by signed IDs, and isolate identities', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the PostgreSQL membership test',
}, async () => {
  const schema = 'spektr_members_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());
  const changes = [];
  const store = createMembershipStore(pool, { async onMembershipsChanged(accountName) {
    const page = await store.list({ accountName });
    changes.push([accountName, page.snapshotUserId, page.memberships.length]);
  } });
  const read = (args = {}) => store.list({ accountName: 'alpha', ...args });
  const noSnapshot = { memberships: [], nextBeforeId: '', syncedAt: '' };
  const group = { chatId: '-1', title: 'Private group', username: '', kind: 'group' };
  const channel = { chatId: '-1004123456789', title: 'Public channel', username: 'example', kind: 'channel' };
  const archived = { ...group, chatId: '-9007199254740993', title: 'Archived group' };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(pool);
    assert.deepEqual(await read(), noSnapshot);
    assert.equal(await store.replace('alpha', '11', [archived, group, channel]), true);
    await store.replace('beta', '22', [channel]);
    assert.deepEqual(changes, [['alpha', '11', 3], ['beta', '22', 1]]);
    const first = await read({ userId: '11', limit: 2 });
    assert.deepEqual(first.memberships, [group, channel]);
    assert.equal(first.nextBeforeId, channel.chatId);
    assert.ok(Date.parse(first.syncedAt));
    const details = createMembershipDetailsStore(pool);
    assert.deepEqual(await details.read('alpha', group.chatId), { membership: group, updatedAt: first.syncedAt });
    const card = { membership: group, participantCount: 0, verified: false, role: 'admin', description: '' };
    const saved = await details.save('alpha', '11', card);
    assert.deepEqual(saved, { ...card, updatedAt: saved.updatedAt });
    assert.ok(Date.parse(saved.updatedAt));
    assert.deepEqual(await details.read('alpha', group.chatId), saved);
    await assert.rejects(details.read('beta', group.chatId), { code: 'NOT_FOUND' });
    await assert.rejects(details.save('alpha', '22', card), { code: 'NOT_FOUND' });
    const last = await read({ beforeId: first.nextBeforeId, limit: 2 });
    assert.deepEqual(last, { memberships: [archived], nextBeforeId: '', syncedAt: first.syncedAt, snapshotUserId: '11' });
    assert.deepEqual(await read({ beforeId: archived.chatId }), { ...last, memberships: [] });
    assert.deepEqual(await read({ userId: '22' }), noSnapshot);

    const renamed = { ...group, title: 'New title', username: 'newname' };
    const staleStart = await store.identify('alpha', '11');
    await pool.query("UPDATE telegram_membership_snapshots SET last_conflict_exit_at=clock_timestamp() WHERE account='alpha'");
    assert.equal(await store.replace('alpha', '11', [archived], staleStart), false);
    assert.equal(changes.length, 2);
    assert.deepEqual(await read({ userId: '11', limit: 2 }), first);
    const freshStart = await store.identify('alpha', '11');
    assert.equal(await store.replace('alpha', '11', [renamed, channel], freshStart), true);
    const confirmed = await read();
    assert.deepEqual(confirmed.memberships, [renamed, channel]);
    assert.deepEqual(await details.read('alpha', group.chatId), { ...saved, membership: renamed });
    // A failure after locking the snapshot must restore the previous owner and complete list.
    await assert.rejects(store.replace('alpha', '33', [{ ...group, kind: 'user' }]), { code: '23514' });
    assert.deepEqual(changes.slice(2), [['alpha', '11', 2]]);
    assert.deepEqual(await read({ userId: '11' }), confirmed);
    assert.deepEqual(await read({ userId: '33' }), noSnapshot);

    await store.replace('beta', '22', [group]);
    await details.save('beta', '22', card);
    await store.replace('beta', '33', [group]);
    assert.equal((await details.read('beta', group.chatId)).role, undefined);
    await store.replace('beta', '22', [channel]);

    await store.identify('alpha', '11');
    assert.deepEqual(await read(), confirmed);
    const beforeIdentityChange = changes.length;
    await store.identify('alpha', '33');
    assert.deepEqual(changes.slice(beforeIdentityChange), [['alpha', undefined, 0]]);
    await assert.rejects(store.replace('alpha', '33', [{ ...group, kind: 'user' }]), { code: '23514' });
    assert.deepEqual(await read(), noSnapshot);
    assert.deepEqual(await read({ userId: '11' }), noSnapshot);

    await store.replace('alpha', '33', []);
    await assert.rejects(details.save('alpha', '11', card), { code: 'NOT_FOUND' });
    assert.deepEqual(await read({ userId: '11' }), noSnapshot);
    const empty = await read();
    assert.deepEqual(empty.memberships, []);
    assert.ok(Date.parse(empty.syncedAt));
    assert.deepEqual(await read({ userId: '33' }), empty);
    assert.deepEqual((await store.list({ accountName: 'beta' })).memberships, [channel]);

    await Promise.all([store.replace('alpha', '33', [group]), store.replace('alpha', '33', [channel, archived])]);
    const final = (await read()).memberships;
    assert.deepEqual(final, final.length === 1 ? [group] : [channel, archived]);
  } finally {
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
