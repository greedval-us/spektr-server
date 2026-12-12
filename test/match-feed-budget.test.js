import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { matchFeedConfig } from '../src/config/database.js';
import { createPool, migrate } from '../src/db/index.js';
import { createMatchFeed } from '../src/modules/matches/infrastructure/postgres/match-feed.js';
import { streamMatch } from '../src/grpc/match-pages.js';

test('a cancelled write releases the stream cursor even when gRPC skips the callback', { timeout: 2000 }, async () => {
  const queries = [];
  const db = Object.assign(new EventEmitter(), {
    release() { queries.push('release'); },
    async query(sql) {
      queries.push(sql);
      if (sql.includes('WITH RECURSIVE')) return { rows: [{
        items: [{ id: '9', sentAt: '2026-01-01' }], collections: [],
      }] };
      if (sql.startsWith('FETCH')) return { rows: [{ value: 'test' }] };
    },
  });
  const feed = createMatchFeed({ connect: async () => db });
  const call = Object.assign(new EventEmitter(), {
    request: {},
    write() {
      this.cancelled = true;
      this.emit('cancelled');
    },
  });
  await streamMatch(async () => 'reader', feed, JSON.stringify)(call);
  assert.deepEqual(queries.slice(-2), ['ROLLBACK', 'release']);
  assert.equal(call.listenerCount('cancelled'), 0);
});

test('SQL bounds the page before building JSON and streams oversized observations from a single snapshot', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the match page budget test',
}, async t => {
  const schema = 'feed_budget_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  await pool.query(`INSERT INTO captured_messages (account,chat_id,message_id,body,sent_at)
    SELECT 'reader',-10012,n,'Report',now() FROM generate_series(1,5) AS n ORDER BY n`);
  await pool.query(`INSERT INTO message_matches(captured_message_id,kind,value,priority,comment,collection_name)
    SELECT id,'phrase',n::text,n,repeat('Я',3600),'News'
    FROM captured_messages CROSS JOIN LATERAL generate_series(1,
      CASE WHEN id=3 THEN 600 WHEN id>3 THEN 300 ELSE 1 END) AS n`);

  const feed = createMatchFeed(pool);
  const query = t.mock.method(pool, 'query');
  const first = await feed.list({ limit: 25 });
  assert.equal(query.mock.callCount(), 1);
  // Inspect the raw database response, before any gRPC truncation.
  const { rows: [raw] } = await query.mock.calls[0].result;
  assert.deepEqual(raw.items.map(item => item.id), ['5']);
  assert.equal(first.nextBeforeId, '5');
  assert.equal(first.items[0].reasons.length, 300);
  assert.equal((await feed.list({ beforeId: '5' })).nextBeforeId, '4');
  await assert.rejects(feed.list({ beforeId: '4' }), { code: 'OUT_OF_RANGE' });
  query.mock.restore();

  const priorities = [];
  const cursor = await feed.stream({ beforeId: '4' }, 'alice', async batch => {
    if (batch.collections) {
      assert.deepEqual(batch.collections, ['News']);
      // Another writer committed between the header and the first cursor read.
      await pool.query('DELETE FROM message_matches WHERE captured_message_id=3 AND priority=600');
      return;
    }
    const [item] = batch.items;
    assert.equal(item.id, '3');
    assert.equal(item.viewed, false);
    assert.ok(item.reasons.length <= matchFeedConfig.streamReasonBatchSize);
    priorities.push(...item.reasons.map(reason => reason.priority));
  });
  assert.deepEqual(priorities, Array.from({ length: 600 }, (_, index) => 600 - index));
  assert.equal(cursor, '3');
  const last = await feed.list({ beforeId: cursor });
  assert.deepEqual(last.items.map(item => item.id), ['2', '1']);
  assert.equal(last.nextBeforeId, '');
});
