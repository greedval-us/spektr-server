import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createMatchFeed } from '../src/modules/matches/infrastructure/postgres/match-feed.js';
import { boundedPage, streamMatch } from '../src/grpc/match-pages.js';

test('the feed version follows visible labels, including empty and over-budget pages', async () => {
  let labels = ['News'];
  let captures = 0;
  const db = Object.assign(new EventEmitter(), {
    release() {},
    async query(sql) {
      if (sql.includes('WITH RECURSIVE')) return { rows: [{
        version: String(++captures), items: [], collections: labels,
      }] };
    },
  });
  const feed = createMatchFeed(Object.assign(db, { connect: async () => db }));
  const first = await feed.list({ knownCollectionsVersion: '' });
  assert.ok(first.collectionsVersion);
  assert.deepEqual(first.collections, labels);
  const request = { knownCollectionsVersion: first.collectionsVersion };
  const next = await feed.list(request);
  assert.equal(next.collectionsVersion, first.collectionsVersion);
  assert.deepEqual(next.collections, []);
  assert.deepEqual((await feed.list()).collections, labels);
  labels = [];
  const frames = [];
  const call = Object.assign(new EventEmitter(), {
    request, write(frame, done) { frames.push(frame); done(); }, end() {},
  });
  await streamMatch(async () => 'user', feed, JSON.stringify)(call);
  assert.equal(frames.length, 1);
  assert.ok(frames[0].collectionsVersion);
  assert.notEqual(frames[0].collectionsVersion, first.collectionsVersion);
  assert.equal(frames[0].nextBeforeId, '');
  const page = { ...first, items: [{ id: '3' }, { id: '2' }], nextBeforeId: '2' };
  const measure = ({ collectionsVersion = '', collections = [], items = [], nextBeforeId = '' }) =>
    'x'.repeat(collectionsVersion.length + collections.length + items.length + nextBeforeId.length);
  const result = boundedPage(page, measure, first.collectionsVersion.length + 3);
  assert.equal(result.collectionsVersion, first.collectionsVersion);
  assert.equal(result.items.length, 1);
  assert.equal(result.nextBeforeId, '3');
});
