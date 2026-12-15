import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate, saveMatches } from '../src/db/index.js';
import { Api } from 'teleproto';
import { EditedMessageEvent } from 'teleproto/events';
import { MessageEvents } from '../src/modules/sessions/infrastructure/telegram/message-events.ts';
import { WorkspaceRetention } from '../src/modules/workspace/retention.ts';
import { Activity } from '../src/modules/workspace/activity.ts';
import { RuleTester } from '../src/modules/workspace/preview.ts';
import { Reviews } from '../src/modules/workspace/reviews.ts';
import { createMatchFeed } from '../src/modules/matches/infrastructure/postgres/match-feed.js';

test('retention drains full batches, stops on partial batches and bounds each table independently', async () => {
  let alerts = 0;
  let audit = 0;
  const db = { async query(sql) {
    if (sql.includes('workspace_alerts')) return { rowCount: ++alerts < 3 ? 5000 : 12 };
    audit++;
    return { rowCount: 5000 };
  } };
  await new WorkspaceRetention(db, 90).prune();
  assert.equal(alerts, 3);
  assert.equal(audit, 10);
});

test('one event subscription distinguishes edits from fresh messages', () => {
  const builder = new MessageEvents({});
  const message = new Api.Message({ id: 1, date: 123, message: 'test', peerId: new Api.PeerChannel({ channelId: 55n }) });
  assert.ok(builder.build(new Api.UpdateEditChannelMessage({ message })) instanceof EditedMessageEvent);
  assert.ok(builder.build(new Api.UpdateEditMessage({ message })) instanceof EditedMessageEvent);
  assert.ok(!(builder.build(new Api.UpdateNewChannelMessage({ message })) instanceof EditedMessageEvent));
});

test('workspace preserves original evidence, groups matching accounts and isolates viewers', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const schema = 'workspace_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = createPool(url.toString());
  t.after(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  await migrate(db);
  const feed = createMatchFeed(db);
  const activity = new Activity(db);
  const rule = { kind: 'phrase', value: 'test', matchedText: 'test', priority: 5 };
  const reviews = new Reviews(db);
  const tester = new RuleTester(db, () => [rule]);
  const row = { account: 'one', senderId: '11', chatId: '-1001234567890', messageId: '201',
    text: 'test', sentAt: new Date('2026-02-01T00:00:00Z') };
  await saveMatches(db, row, [rule]);
  await saveMatches(db, { ...row, text: 'test edit', details: { editedAt: '2026-02-02T00:00:00Z' } }, [rule]);
  await saveMatches(db, row, [rule]);
  const [current] = (await feed.list({ review: {} }, 'alice')).items;
  assert.equal(current.text, 'test edit');
  assert.equal(current.review.original, 'test');
  await saveMatches(db, { ...row, liveEdit: true, text: 'unrelated', details: { editedAt: '2026-02-04T00:00:00Z' } }, []);
  await saveMatches(db, { ...row, text: 'test stale', details: { editedAt: '2026-02-03T00:00:00Z' } }, [rule]);
  const [previous] = (await feed.list({ review: {} }, 'alice')).items;
  assert.equal(previous.review.previousMatch, true);
  assert.equal(previous.text, 'test edit');
  const change = { ...current.review.entry, favorite: true, tag: 'Yes', note: 'private', status: 'working' };
  await reviews.save('alice', change);
  await assert.rejects(reviews.save('alice', change), { code: 'ABORTED' });
  const request = { review: { tag: 'yes', favorites: true, status: 'working', start: '2026-02-01', end: '2026-02-01' } };
  assert.equal((await feed.list(request, 'alice')).items[0].review.entry.note, 'private');
  assert.equal((await feed.list(request, 'bob')).items.length, 0);
  const baseline = await activity.matchAlerts('alice', '');
  assert.deepEqual(baseline.priorities, []);
  await saveMatches(db, { ...row, account: 'two' }, [rule]);
  for (const grouping of ['copies', 'post']) {
    const result = await feed.list({ search: 'test', review: { grouping } }, 'alice');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].review.accounts, 'one, two');
    assert.equal(result.items[0].review.copies, 2);
  }
  await activity.record('alice', '/service/SaveReview', change);
  assert.equal((await activity.list('alice')).alerts.length, 2);
  await activity.preferences('alice', { revision: '0', alerts: true, priority: 6 });
  assert.deepEqual((await activity.matchAlerts('alice', baseline.lastId)).priorities, []);
  const batch = await activity.matchAlerts('bob', baseline.lastId);
  assert.deepEqual(batch.priorities, [5]);
  assert.deepEqual((await activity.matchAlerts('bob', batch.lastId)).priorities, []);
  await assert.rejects(activity.matchAlerts('bob', '-1'), { code: 'INVALID_ARGUMENT' });
  const page = await activity.list('alice');
  assert.equal(page.alerts.length, 0);
  assert.equal(page.audit[0].event, 'SaveReview');
  assert.equal(JSON.stringify(page.audit).includes('private'), false);
  const dates = async () => (await feed.list({ sortBy: 'detectedAt' }, 'alice')).items.map(item => item.detectedAt);
  const before = await dates();
  assert.ok(before.length && before.every(Boolean));
  await db.query("UPDATE workspace_alerts SET created_at=now()-interval '100 days'");
  await new WorkspaceRetention(db, 0).prune();
  assert.equal((await activity.list('bob')).alerts.length, 2);
  await new WorkspaceRetention(db, 90).prune();
  assert.equal((await activity.list('bob')).alerts.length, 0);
  assert.equal((await activity.list('bob')).audit.length, 1);
  assert.deepEqual(await dates(), before);
  await assert.rejects(activity.backup(), { code: 'FAILED_PRECONDITION' });
  assert.equal((await tester.preview({ text: 'test' })).total, 1);
  await assert.rejects(feed.list({ review: { start: '2026-02-31' } }), { code: 'INVALID_ARGUMENT' });

  await t.test('a slow transaction publishes its alert after a faster commit without losing the cursor', async () => {
    const slow = await db.connect();
    const baseline = await activity.matchAlerts('bob', '');
    try {
      await slow.query('BEGIN');
      await slow.query(`INSERT INTO captured_messages(account,chat_id,message_id,sender_id,body,sent_at,priority)
        VALUES ('one',-1001234567890,203,11,'slow',now(),7)`);
      await saveMatches(db, { ...row, messageId: '204' }, [rule]);
      const first = await activity.matchAlerts('bob', baseline.lastId);
      assert.deepEqual(first.priorities, [5]);
      await slow.query('COMMIT');
      const second = await activity.matchAlerts('bob', first.lastId);
      assert.deepEqual(second.priorities, [7]);
      assert.deepEqual((await activity.matchAlerts('bob', second.lastId)).priorities, []);
    } finally {
      await slow.query('ROLLBACK');
      slow.release();
    }
  });

  await t.test('equal-second edits use Telegram pts and stale history cannot revert them', async () => {
    const edit = (text, editPts, matches = [rule]) => saveMatches(db, {
      ...row, messageId: '205', text, liveEdit: !!editPts, details: { editedAt: '2026-02-08T00:00:00Z', editPts },
    }, matches);
    await edit('first', 11);
    await edit('second', 12);
    await edit('late', 11);
    await edit('history', undefined);
    const read = async () => (await db.query(`SELECT body, message_details->>'unmatchedEdit' AS removed
      FROM captured_messages WHERE message_id=205`)).rows[0];
    assert.deepEqual(await read(), { body: 'second', removed: null });
    await edit('removed', 14, []);
    await edit('delayed', 13);
    assert.ok((await read()).removed);
    await edit('second', 15);
    assert.deepEqual(await read(), { body: 'second', removed: null });
  });
});
