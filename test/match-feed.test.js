import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { createMatchFeed } from '../src/modules/matches/infrastructure/postgres/match-feed.js';
import { conversationOrigin } from '../src/modules/matches/infrastructure/postgres/conversation-origin.ts';
import { discussionLinks, telegramPost } from '../src/modules/matches/domain/telegram-links.ts';

test('validates both Telegram link paths and the signed 32-bit message ID range', () => {
  const discussion = { channelId: '-100456', postId: '2147483647', discussionChatId: '-100123' };
  assert.deepEqual(discussionLinks(discussion, '-100123', '2147483647', 'news'), {
    postUrl: 'https://t.me/news/2147483647', commentUrl: 'https://t.me/news/2147483647?comment=2147483647',
  });
  for (const id of ['0', '01', '-9', '2147483648', '7?comment=90', 7, null]) {
    assert.equal(telegramPost('-100123', id), '');
    assert.equal(discussionLinks(discussion, '-100123', id).commentUrl, '');
  }
  assert.equal(telegramPost('-100123', '9', 'abc/../evil'), 'https://t.me/c/123/9');
});

test('rejects malformed filters, oversized limits and out-of-range decimal identifiers before querying', async () => {
  const feed = createMatchFeed({});
  for (const options of [
    { review: { senderId: '1%' } }, { review: { senderId: '0' } }, { review: { senderId: '9223372036854775808' } },
    { collections: 'News' }, { collections: [''] }, { collections: [1] }, { collections: ['A'], collection: 'B' },
    { sortBy: 'sql' }, { ascending: 1 }, { sortBy: 'priority', beforeId: '1' }, { kind: 'channel' }, { search: '\ud800' }, { collection: 'x\0y' }, { minPriority: 0 },
    { minPriority: '-1' }, { minPriority: '2147483648' }, { minPriority: '1.5' }, { beforeId: '0' },
    { beforeId: '01' }, { beforeId: '9223372036854775808' }, { beforeId: 123 },
    { limit: -1 }, { limit: 0.5 }, { limit: 101 }, { limit: '5' },
  ]) await assert.rejects(feed.list(options), { code: 'INVALID_ARGUMENT' });
});

test('distinguishes channel posts from group messages without inferring the type from a permalink', async () => {
  const base = { kind: 'message', sentAt: '2026-06-01T01:02:03Z', chatId: '-100123', messageId: '9' };
  const items = [
    { ...base, chatKind: 'channel', sourceKind: 'group' },
    { ...base, chatKind: 'supergroup', sourceKind: 'channel' },
    { ...base, chatKind: 'group' },
    { ...base, chatKind: 'channel_or_supergroup', sourceKind: 'group' },
    { ...base, chatKind: null, sourceKind: 'channel' },
    { ...base, chatKind: 'channel_or_supergroup', sourceUsername: 'news' },
    { ...base, kind: 'comment', chatKind: 'supergroup', sourceKind: 'channel' },
  ];
  const feed = createMatchFeed({ query: async () => ({ rows: [{ items, collections: [] }] }) });
  const page = await feed.list();
  assert.deepEqual(page.items.map(item => item.chatKind),
    ['channel', 'supergroup', 'group', 'group', 'channel', undefined, undefined]);
  assert.deepEqual(page.items.map(item => item.kind), items.map(item => item.kind));
});

test('constructs Telegram links from the captured peer and verified discussion IDs', async () => {
  const base = { id: '9', sentAt: '2026-06-01T01:02:03Z', kind: 'message', chatId: '-100123', messageId: '9' };
  const discussion = { channelId: '-100456', postId: '7', discussionChatId: '-100123',
    postUrl: 'https://elsewhere.invalid/7', commentUrl: 'javascript:alert(1)' };
  const rows = [
    { ...base, chatKind: 'channel_or_supergroup' }, { ...base, chatKind: 'supergroup' },
    { ...base, chatKind: 'group' }, { ...base, chatKind: null },
    { ...base, chatKind: 'channel', messageId: '9007199254740993' },
    { ...base, kind: 'comment', discussion },
    { ...base, kind: 'comment', discussion: { ...discussion, discussionChatId: '-100456' } },
    { ...base, kind: 'comment', discussion: { ...discussion, channelId: '-400' } },
    { ...base, sourceUsername: 'news' }, { ...base, sourceUsername: 'Login' },
  ];
  const feed = createMatchFeed({ query: async () => ({ rows: [{ items: rows, collections: [] }] }) });
  const page = await feed.list();
  assert.deepEqual(page.items.map(({ postUrl, commentUrl }) => [postUrl, commentUrl]), [
    ['https://t.me/c/123/9', ''], ['https://t.me/c/123/9', ''], ['', ''], ['', ''], ['', ''],
    ['https://t.me/c/456/7', 'https://t.me/c/456/7?comment=9'], ['', ''], ['', ''],
    ['https://t.me/news/9', ''], ['https://t.me/c/123/9', ''],
  ]);
});

test('pages captures once, searches sources and snapshots literally and returns historical collections on empty pages', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the PostgreSQL match feed test',
}, async t => {
  const schema = 'spektr_test_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  t.after(() => admin.end());
  await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());
  try {
    await migrate(pool);
    await pool.query('INSERT INTO monitored_telegram_users(user_id,priority) SELECT i,i-1 FROM generate_series(1,101) i');
    await pool.query("INSERT INTO monitored_phrases(phrase,phrase_key,priority) VALUES ('abc','abc',100),('def','def',900)");
    const catalog = createRuleCatalog(pool);
    const priorities = await catalog.listPriorities(0);
    assert.equal(priorities.more, true);
    assert.deepEqual(priorities.priorities.slice(0, 3), [900, 100, 99]);
    assert.deepEqual(await catalog.listPriorities(100), { priorities: [1, 0], more: false });
    const indexes = await pool.query(`SELECT EXISTS(SELECT FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
      WHERE e.extname='pg_trgm' AND has_schema_privilege(n.oid, 'USAGE')) AS available,
      to_regclass('captured_messages_search_idx') IS NOT NULL AS captures,
      to_regclass('message_matches_search_idx') IS NOT NULL AS reasons`);
    const { available, captures, reasons } = indexes.rows[0];
    assert.equal(captures, available);
    assert.equal(reasons, available);
    const feed = createMatchFeed(pool);
    const empty = { items: [], collections: [], nextBeforeId: '' };
    assert.deepEqual(await feed.list(), empty);
    await pool.query('ALTER TABLE captured_messages ALTER COLUMN id RESTART WITH 9007199254740993');
    const sentAt = new Date('2026-01-02T03:04:05.000Z');
    const message = { account: 'primary', chatId: '-8', senderId: '9007199254740995', sentAt, messageId: '1', text: 'Legacy' };
    const phrase = { kind: 'phrase', value: 'legacy', priority: 0 };
    await saveMatches(pool, message, [phrase]);
    const group = { ...message, account: 'secondary', chatId: '-100123', messageId: '9', text: 'Arrival: 30%_today. Приём.',
      details: { chat: { kind: 'supergroup', title: 'Depot', username: 'depotnews' },
        sender: { firstName: 'Alex', lastName: 'River', username: 'alexriver' },
        discussion: { discussionChatId: '-100123', channelId: '-100456', postId: '7' } } };
    const first = { kind: 'phrase', value: 'arrival', priority: 1, matchedText: 'Arrival', collectionId: '8', collectionName: 'Archive', comment: 'First snapshot' };
    const second = { kind: 'sender', value: message.senderId, matchedText: message.senderId, priority: 12, collectionId: '9', collectionName: 'Authors', comment: 'Source note' };
    await saveMatches(pool, group, [first, second]);
    await saveMatches(pool, { ...message, messageId: '10', text: 'Unrelated' }, [{ ...first, collectionId: '10' }]);

    const senderPage = await feed.list({ review: { senderId: message.senderId } }, 'viewer');
    const lookup = conversationOrigin(pool);
    const linked = await lookup(senderPage.items[1].id);
    assert.deepEqual(linked.discussion, group.details.discussion);
    assert.equal(linked.anchor, 9);
    assert.equal((await lookup(senderPage.items[0].id)).discussion, null);
    assert.deepEqual(senderPage.items.map(row => row.account), ['primary', 'secondary', 'primary']);
    assert.deepEqual((await feed.list({ review: { senderId: '900719925474099' } }, 'viewer')).items, []);
    const collections = ['Archive', 'Authors'];
    const page = await feed.list({ limit: 2 });
    assert.deepEqual(page.collections, collections);
    assert.deepEqual(page.items.map(item => item.id), ['9007199254740995', '9007199254740994']);
    assert.equal(page.nextBeforeId, '9007199254740994');
    for (const sortBy of ['sentAt', 'detectedAt', 'priority', 'senderId', 'sender', 'chatTitle', 'kind', 'count', 'viewed']) {
      const ids = [];
      for (const ascending of [false, true]) {
        const request = { sortBy, ascending, limit: 1 };
        const seen = [];
        let beforeId = '';
        do {
          const part = await feed.list({ ...request, beforeId }, 'reader');
          seen.push(part.items[0].id);
          assert.ok(seen.length <= 3);
          beforeId = part.nextBeforeId;
        } while (beforeId);
        assert.equal(new Set(seen).size, 3);
        ids.push(seen);
      }
      assert.deepEqual(ids[0], ids[1].reverse());
      if (['priority', 'count'].includes(sortBy)) assert.equal(ids[0][0], page.nextBeforeId);
    }
    for (const ascending of [true, false]) {
      const viewer = 'changed-' + ascending;
      let beforeId = '';
      const seen = [];
      do {
        const part = await feed.list({ sortBy: 'viewed', ascending, limit: 1, beforeId }, viewer);
        const id = part.items[0].id;
        seen.push(id);
        assert.ok(seen.length <= 3);
        await pool.query('INSERT INTO match_views(viewer,captured_message_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [viewer, id]);
        beforeId = part.nextBeforeId;
      } while (beforeId);
      assert.equal(new Set(seen).size, 3);
    }
    const query = { kind: 'comment', collection: 'Authors', search: '30%_today', minPriority: '12',
      review: { source: '@depotnews', account: 'secondary', status: 'new', grouping: 'post' } };
    assert.deepEqual(await feed.countUnread({ limit: 1, beforeId: '1' }, 'reader'), { count: '3' });
    assert.deepEqual(await feed.countUnread(query, 'reader'), { count: '1' });
    assert.deepEqual(await feed.countUnread({ ...query, collection: 'Archive' }, 'reader'), { count: '0' });
    assert.deepEqual(await feed.countUnread({ review: { favorites: true } }, 'reader'), { count: '0' });
    await pool.query('INSERT INTO match_views(viewer,captured_message_id) VALUES ($1,$2)', ['counter', page.nextBeforeId]);
    assert.deepEqual(await feed.countUnread(query, 'counter'), { count: '0' });
    assert.deepEqual(await feed.countUnread({ search: 'Depot' }, 'reader'), { count: '1' });
    await assert.rejects(feed.markFiltered({}, 'bulk'), { code: 'INVALID_ARGUMENT' });
    const unread = { unreadOnly: true, review: {}, kind: 'message' };
    const firstPage = await feed.list({ ...unread, limit: 1 }, 'bulk');
    assert.ok(firstPage.nextBeforeId);
    await feed.markFiltered(unread, 'bulk');
    assert.equal((await feed.list(unread, 'bulk')).items.length, 0);
    assert.deepEqual(await feed.countUnread({}, 'bulk'), { count: '1' });
    assert.deepEqual(await feed.countUnread({}, 'reader'), { count: '3' });
    const groupedUnread = { ...query, unreadOnly: true, sortBy: 'priority' };
    assert.equal((await feed.list(groupedUnread, 'bulk')).items.length, 1);
    await feed.markFiltered(groupedUnread, 'bulk');
    await feed.markFiltered(groupedUnread, 'bulk');
    assert.equal((await feed.list(groupedUnread, 'bulk')).items.length, 0);
    assert.deepEqual(await feed.countUnread({}, 'bulk'), { count: '0' });
    assert.equal((await feed.list({}, 'bulk')).items.length, 3);
    const grouped = await feed.list({ sortBy: 'kind', review: { grouping: 'copies' }, search: 'Depot' }, 'reader');
    assert.equal(grouped.items[0].id, page.nextBeforeId);
    for (const source of ['@DEPOTNEWS', 'depotnews', 'Dep', '-100456']) {
      const filtered = await feed.list({ review: { source }, kind: 'comment', collection: 'Authors' }, 'reader');
      assert.deepEqual(filtered.items.map(item => item.id), [page.nextBeforeId]);
    }
    assert.ok(Date.parse(page.items[1].detectedAt));
    const comment = {
      author: { senderId: message.senderId, username: 'alexriver', senderKind: '', signature: '', verified: false, messageId: '9' },
      senderId: message.senderId, detectedAt: page.items[1].detectedAt, id: page.nextBeforeId, account: 'secondary', chatTitle: 'Depot', sender: 'Alex River',
      text: group.text, sentAt: sentAt.toISOString(), kind: 'comment', postUrl: 'https://t.me/c/456/7',
      commentUrl: 'https://t.me/c/456/7?comment=9', priority: 12, reasons: [
        { kind: 'sender', value: second.value, matchedText: second.value, priority: 12, collection: 'Authors', comment: 'Source note' },
        { kind: 'phrase', value: 'arrival', matchedText: 'Arrival', priority: 1, collection: 'Archive', comment: 'First snapshot' },
      ] };
    assert.deepEqual(page.items[1], comment);
    // A new capture between requests must not move the boundary or duplicate items on the next page.
    await saveMatches(pool, { ...message, messageId: '11' }, [phrase]);
    const last = await feed.list({ beforeId: page.nextBeforeId, limit: 2, minPriority: '0', kind: 'message' });
    assert.deepEqual(last, { collections, nextBeforeId: '', items: [{
      senderId: message.senderId, detectedAt: last.items[0].detectedAt,
      id: '9007199254740993', account: 'primary', chatTitle: '-8', sender: message.senderId, text: 'Legacy',
      sentAt: sentAt.toISOString(), kind: 'message', priority: 0, postUrl: '', commentUrl: '',
      reasons: [{ kind: 'phrase', value: 'legacy', matchedText: '', priority: 0, collection: '', comment: '' }],
    }] });
    for (const search of ['%_', 'ПРИЁМ', 'aLeX rIvEr', '@AlexRiver', '@depotnews', 'depot', 'secondary', 'source note', 'authors', message.senderId]) {
      assert.deepEqual((await feed.list({ kind: 'comment', search })).items, [comment]);
    }
    assert.deepEqual((await feed.list({ collections: ['Authors', 'Archive'] })).items, page.items);
    assert.deepEqual((await feed.list({ collection: 'Authors', minPriority: '12' })).items, [comment]);
    for (const filter of [{ collection: 'Archive', minPriority: '12' }, { collection: 'Archive', search: 'source note' },
      { search: '%nomatch' }, { kind: 'message', search: '%_' }, { beforeId: '1' }]) {
      assert.deepEqual(await feed.list(filter), { ...empty, collections });
    }
    await pool.query(`INSERT INTO telegram_membership_snapshots (account, telegram_user_id, synced_at)
      VALUES ('secondary', 49, now())`);
    await pool.query(`INSERT INTO telegram_memberships (account, chat_id, title, username, kind)
      VALUES ('secondary', -100456, 'Public channel', 'city_news', 'channel'),
             ('secondary', -100123, 'Discussion', 'city_group', 'group')`);
    const [publicComment] = (await feed.list({ kind: 'comment' })).items;
    assert.equal(publicComment.postUrl, 'https://t.me/city_news/7');
    assert.equal(publicComment.commentUrl, 'https://t.me/city_news/7?comment=9');
    // The SQL lookup and the link builder must accept the same canonical signed IDs.
    const channelId = '-1001234567890123456';
    await pool.query('UPDATE telegram_memberships SET chat_id=$1 WHERE chat_id=-100456', [channelId]);
    await pool.query(`UPDATE captured_messages
      SET message_details=jsonb_set(message_details, '{discussion,channelId}', to_jsonb($1::text))
      WHERE account='secondary'`, [channelId]);
    assert.equal((await feed.list({ kind: 'comment' })).items[0].postUrl, 'https://t.me/city_news/7');
    await pool.query(`UPDATE captured_messages
      SET message_details=jsonb_set(message_details, '{discussion,channelId}', to_jsonb($1::text))
      WHERE account='secondary'`, [channelId + '0']);
    assert.equal((await feed.list({ kind: 'comment' })).items[0].postUrl, '');
    // A label cache hit must not survive a visibility change or a reason edit.
    await pool.query("UPDATE message_matches SET collection_name = 'New' WHERE collection_name = 'Authors'");
    assert.deepEqual((await feed.list()).collections, ['Archive', 'New']);
    await pool.query(`UPDATE captured_messages SET message_details = '{"protectedContent":true}' WHERE account='secondary'`);
    assert.deepEqual((await feed.list()).collections, ['Archive']);
    const snapshot = await feed.list({ knownCollectionsVersion: '' });
    await catalog.saveCollection({ name: 'New' });
    const created = await feed.list({ knownCollectionsVersion: snapshot.collectionsVersion, collections: ['New'] });
    assert.deepEqual(created.items, []);
    assert.deepEqual(created.collections, ['Archive', 'New']);
    assert.notEqual(created.collectionsVersion, snapshot.collectionsVersion);
    const [collection] = (await catalog.listRules()).collections;
    await catalog.saveCollection({ ...collection, name: 'Archive' });
    const renamed = await feed.list({ knownCollectionsVersion: created.collectionsVersion });
    assert.deepEqual(renamed.collections, ['Archive']);
    assert.equal(renamed.collectionsVersion, snapshot.collectionsVersion);
    const [updated] = (await catalog.listRules()).collections;
    await catalog.deleteCollection(updated);
    assert.deepEqual((await feed.list({ knownCollectionsVersion: renamed.collectionsVersion })).collections, []);
    assert.deepEqual((await feed.list()).collections, ['Archive']);
    assert.deepEqual((await feed.list({ search: 'source note' })).items, []);
    await saveMatches(pool, { ...message, messageId: '12', text: 'path\\100%_done' },
      [{ ...phrase, value: 'unique-term', comment: 'Alpha\\Omega' }]);
    for (const search of ['path\\100%_', 'alpha\\omega', '12\nunique-term']) {
      assert.equal((await feed.list({ search })).items.length, 1, search);
    }
    assert.equal((await feed.list({ search: '100__done' })).items.length, 0);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
