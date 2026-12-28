import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { createPool } from '../src/db/index.js';
import { PostgresSources } from '../src/modules/monitoring/postgres.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';

test('legacy 337 + 70 markers get a single bounded review without duplicate or premature retries',
  { skip: !process.env.TEST_DATABASE_URL }, async t => {
    const schema = 'review_' + randomUUID().replaceAll('-', '');
    const connection = new URL(process.env.TEST_DATABASE_URL);
    const admin = createPool(connection.href);
    await admin.query('CREATE SCHEMA ' + schema);
    connection.searchParams.set('options', '-c search_path=' + schema);
    const pool = createPool(connection.href);
    t.after(async () => {
      await pool.end();
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
    });
    const directory = new URL('../migrations/', import.meta.url);
    const migration = name => readFile(new URL(name, directory), 'utf8');
    const prior = (await readdir(directory)).filter(name => name.endsWith('.sql') && name < '053_').sort();
    for (const name of prior) await pool.query(await migration(name));
    await pool.query(`INSERT INTO telegram_deferred_replies
      (telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason)
      SELECT 7,-45,n,CASE WHEN n<=328 THEN 8 ELSE 7 END,
        CASE WHEN n>328 THEN now()+interval '1 hour' END,
        CASE WHEN n<=300 OR n BETWEEN 329 AND 365 THEN 'unknown' ELSE 'unresolved' END
      FROM generate_series(1,407) n`);
    await pool.query(await migration('053_reply_context_review.sql'));
    for (const name of (await readdir(directory)).filter(n=>n.endsWith('.sql') && n>='054_').sort()) {
      await pool.query(await migration(name));
    }
    await pool.query(`
      INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('review',7);
      INSERT INTO telegram_membership_snapshots(account,telegram_user_id,synced_at) VALUES ('review',7,now());
      INSERT INTO telegram_memberships(account,chat_id,title,username,kind) VALUES ('review',-45,'Group','','channel')`);
    const sources = new PostgresSources(pool);
    await pool.query(`INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('reassigned',8);
      INSERT INTO telegram_membership_snapshots(account,telegram_user_id,synced_at) VALUES ('reassigned',7,now());
      INSERT INTO telegram_memberships(account,chat_id,title,username,kind) VALUES ('reassigned',-90,'Old','','channel');
      INSERT INTO telegram_deferred_replies (telegram_user_id,chat_id,message_id,retry_at)
      VALUES (7,-90,411,now()), (7,-45,412,now())`);
    const metrics = await sources.metrics();
    assert.equal(metrics.commentWindowDays, 7);
    // The reassigned snapshot grants no access. Only the current member is due.
    assert.equal(metrics.unavailableReplies, 1);
    assert.equal(metrics.overdueWithoutMembership, 0);
    assert.equal(metrics.overdueReplies, 1);
    assert.equal(metrics.activeReplies, 408);
    await pool.query('DELETE FROM telegram_deferred_replies WHERE message_id IN (411,412)');
    await pool.query("DELETE FROM telegram_membership_snapshots WHERE account='reassigned'");
    const [source] = await sources.list('', 0);
    assert.equal(source.pending, 407);
    assert.equal(source.recovering, 328);
    assert.equal(source.exhausted, 0);
    await sources.change({ accountName: 'review', userId: '7', chatId: '-45', revision: '0', action: 'retry' });
    const queue = new DeferredReplies(pool);
    const identity = { accountName: 'review', userId: '7', chatId: '-45' };
    const firstPage = await sources.deferred(identity, 0);
    assert.equal(firstPage.items.length,20);
    assert.equal(firstPage.hasMore,true);
    assert.equal(firstPage.items[0].checkedAt,'');
    assert.equal((await sources.deferred(identity,20)).items[0].messageId,21);
    assert.deepEqual((await sources.deferred({ ...identity, userId: '8' },0)).items,[]);
    assert.deepEqual((await sources.deferred({ ...identity, accountName: 'other' },0)).items,[]);
    const allowed = new Set(['-45']);
    assert.deepEqual(await queue.due('7', undefined, undefined, new Set(['-90'])), []);
    const seen = new Set();
    for (;;) {
      const rows = await queue.due('7', allowed, undefined, allowed);
      if (!rows.length) break;
      assert.ok(rows.length <= 12);
      for (const row of rows) {
        assert.ok(!seen.has(row.messageId));
        seen.add(row.messageId);
        await queue.settle('7', row, row.messageId % 2 ? 'root_missing' : 'root_unverified');
      }
    }
    assert.equal(seen.size, 328);
    const [after] = await sources.list('', 0);
    assert.equal(after.pending, 79);
    assert.equal(after.recovering, 0);
    assert.equal(after.exhausted, 328);
    const { rows } = await pool.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE attempts=7 AND retry_at>now())::int AS scheduled
      FROM telegram_deferred_replies`);
    assert.deepEqual(rows, [{ total: 407, scheduled: 79 }]);
    await pool.query(`UPDATE telegram_deferred_replies SET checked_at=now()-interval '25 hours'
      WHERE attempts=8 AND last_reason='root_missing'`);
    assert.equal((await queue.due('7',undefined,new Set(),allowed)).length,0);
    // All categories get service even under a full, permanently older backlog.
    await pool.query(`INSERT INTO telegram_deferred_replies
      (telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason,review_pending)
      SELECT 7,-45,n,CASE WHEN n=2001 THEN 8 ELSE 1 END,
        CASE WHEN n=2001 THEN NULL WHEN n>=2002 THEN now() ELSE now()-interval '3 hours' END,
        CASE WHEN n=2002 THEN 'transient' WHEN n=2003 THEN 'access' ELSE 'unknown' END,n=2001
      FROM generate_series(1001,2003) n`);
    const saturated=await queue.due('7',allowed,allowed,allowed);
    const ids=new Set(saturated.map(r=>r.messageId));
    assert.equal(ids.size,48);
    for(const id of [1001,2001,2002,2003]) assert.ok(ids.has(id));
    const safety=saturated.filter(r=>r.messageId<329);
    assert.equal(safety.length,1);
    assert.equal(safety[0].attempts, 8);
    assert.equal(await queue.nextDelay('7',allowed),0);
    await queue.settle('7',safety[0],'root_missing');
    await pool.query('DELETE FROM telegram_deferred_replies WHERE message_id>1000');
    const review=await queue.due('7',undefined,allowed,allowed);
    assert.equal(review.length,1);
    await queue.settle('7',review[0],'root_missing');
    const next=await queue.due('7',undefined,allowed,allowed);
    assert.equal(next.length,1);
    assert.notEqual(next[0].messageId,review[0].messageId);
    await queue.settle('7',next[0],'root_restricted');
    const marker = { chatId: '-45', messageId: 408, parentId: 90, rootId: 51 };
    await queue.enqueue('7',marker);
    const [original] = await queue.due('7');
    await queue.recordLimit('7',original,{ stage: 'message', result: 'limited', rpc: 'FLOOD_WAIT_120' });
    const [limited] = (await sources.deferred(identity,407)).items;
    assert.equal(limited.attempts,0);
    assert.equal(limited.rpc,'FLOOD_WAIT_120');
    assert.deepEqual(await queue.due('7'),[original]);
    const check = { stage: 'discussion', result: 'denied', rpc: 'CHANNEL_PRIVATE' };
    await queue.settle('7',original,'access',check);
    const details = async () => (await sources.deferred(identity,407)).items;
    const [failure] = await details();
    assert.equal(failure.parentId,90);
    assert.equal(failure.rootId,51);
    assert.ok(Date.parse(failure.checkedAt));
    assert.equal(failure.rpc,'CHANNEL_PRIVATE');
    assert.equal(failure.result,'denied');
    await queue.enqueue('7',{ ...marker, edited: true, editPts: 6, parentId: 92 });
    await queue.settle('7',original,'access',check);
    const [fresh] = await details();
    assert.equal(fresh.parentId,92);
    assert.equal(fresh.rpc,'');
    assert.equal(fresh.checkedAt,'');
    await queue.settle('7',(await queue.due('7'))[0],true);
    assert.deepEqual(await details(),[]);
    await pool.query(`UPDATE telegram_deferred_replies SET checked_at=now()-interval '2 days'
      WHERE attempts=8 AND last_reason='root_unverified' AND message_id=2`);
    const [unverified] = await queue.due('7',undefined,allowed,allowed);
    assert.equal(unverified.messageId, 2);
    await queue.settle('7', unverified, 'root_unverified');
    await pool.query("UPDATE telegram_deferred_replies SET checked_at=now()-interval '2 days' WHERE message_id=2");
    assert.notEqual((await queue.due('7',undefined,allowed,allowed))[0]?.messageId, 2);
  });
