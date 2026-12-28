import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Api, utils } from 'teleproto';
import { createPool, migrate } from '../src/db/index.js';
import { recoverReplies } from '../src/modules/monitoring/reply-recovery.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('local recovery of 314 exhausted replies isolates 634 active rows and rejects stale plans',
  { skip: !databaseUrl }, async t => {
    const schema = 'replies_' + randomUUID().replaceAll('-', '');
    const admin = createPool(databaseUrl);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', '-c search_path=' + schema);
    const pool = createPool(url.toString());
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(pool);
    const queue = new DeferredReplies(pool);
    const accounts = ['work-1','work-2','work-3','work-4','work-5'];
    const entity = new Api.Channel({ id: 333n, accessHash: 1n, megagroup: true, date: 1 });
    const chat = utils.getPeerId(entity);
    await pool.query(`
      INSERT INTO telegram_accounts(account,telegram_user_id) SELECT 'work-'||i,i FROM generate_series(1,5) i;
      INSERT INTO telegram_membership_snapshots(account,telegram_user_id,synced_at)
        SELECT account,telegram_user_id,now() FROM telegram_accounts;
      INSERT INTO telegram_memberships(account,chat_id,title,username,kind)
        SELECT account,${chat},'Group','','channel' FROM telegram_accounts;
      INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at)
        SELECT uid,${chat},n,8,NULL FROM (VALUES (1,4),(2,3),(3,137),(4,162),(5,8)) v(uid,total),
        LATERAL generate_series(1,total) n;
      INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,retry_at)
        SELECT CASE WHEN n<=225 THEN 3 ELSE 4 END,${chat},1000+n,
        CASE WHEN n<=381 THEN now()-interval '1 hour' ELSE now()+interval '1 day' END
        FROM generate_series(1,634) n`);
    const active = async () => (await pool.query('SELECT * FROM telegram_deferred_replies WHERE attempts<8 ORDER BY revision')).rows;
    const before = await active();
    assert.equal(before.length, 634);
    const plan = await recoverReplies(pool, accounts);
    assert.equal(plan.scheduled, 0);
    assert.equal(plan.summary['work-3'].eligible, 137);
    assert.equal(plan.summary['work-4'].eligible, 162);
    // A scheduled manual retry in a departed chat cannot monopolize the whole account.
    await pool.query(`INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at)
      VALUES (3,-42,10,8,now()-interval '1 hour')`);
    assert.equal((await recoverReplies(pool, accounts)).summary['work-3'].eligible,137);
    await pool.query('DELETE FROM telegram_deferred_replies WHERE chat_id=-42');
    await pool.query(`INSERT INTO chat_capture_settings(account,telegram_user_id,chat_id,paused)
      VALUES ('work-1',1,${chat},true)`);
    await assert.rejects(recoverReplies(pool, accounts, plan.digest));
    assert.equal((await recoverReplies(pool, accounts)).summary['work-1'].blocked, 4);
    await pool.query('DELETE FROM chat_capture_settings');
    const results = await Promise.allSettled([1,2].map(() => recoverReplies(pool, accounts, plan.digest)));
    assert.deepEqual(results.filter(r => r.status === 'fulfilled').map(r => r.value.scheduled), [314]);
    assert.deepEqual(await active(), before);
    await assert.rejects(recoverReplies(pool, accounts, plan.digest));
    const slots = await pool.query(`SELECT count(*)::int AS n FROM telegram_deferred_replies WHERE attempts=8
      AND retry_at IS NOT NULL GROUP BY telegram_user_id,retry_at`);
    assert.equal(Math.max(...slots.rows.map(s => s.n)), 12);
    const members = new Set([chat]);
    assert.equal((await queue.due('3', undefined, new Set())).length, 12);
    const first = await queue.due('3', undefined, members);
    assert.equal(first.length, 48);
    assert.equal(new Set(first.map(r => r.messageId)).size, 48);
    assert.equal(first.filter(r => r.messageId > 1000).length, 47);
    assert.equal(first.filter(r => r.messageId < 1000).length, 1);
    // Move only the test clock's recovery slots forward. Existing work stays scheduled.
    await pool.query(`UPDATE telegram_deferred_replies SET retry_at=now()-interval '2 hours' WHERE attempts=8`);
    const seen = new Set();
    let calls = 0;
    for (let i = 1; i <= 5; i++) {
      const userId = String(i);
      for (;;) {
        const due = (await queue.due(userId, undefined, members)).filter(r => r.messageId < 1000);
        if (!due.length) break;
        assert.ok(due.length <= 12);
        await retryReplies({ userId, due, store: { deferred: queue }, readable: new Map([[chat, entity]]),
          canRead: () => true, requestsFor: () => ({ request: fn => fn() }),
          client: { getMessages: async (_, { ids }) => {
            calls++;
            return ids.map(id => new Api.Message({ id, date: 42, peerId: utils.getPeer(entity) }));
          } },
          processMessage: async (message, source, get, visitor, defer) => {
            const key = userId + ':' + message.id;
            assert.ok(!seen.has(key));
            seen.add(key);
            if (key === '3:1') await defer();
          } });
      }
    }
    assert.equal(seen.size, 314);
    assert.equal(calls, 29);
    assert.deepEqual(await active(), before);
    assert.deepEqual((await pool.query(`SELECT attempts,last_reason,retry_at FROM telegram_deferred_replies
      WHERE attempts>=8`)).rows, [{ attempts: 8, last_reason: 'root_unverified', retry_at: null }]);
  });
