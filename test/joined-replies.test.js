import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { PostgresSources } from '../src/modules/monitoring/postgres.ts';
import { createHistoryStore } from '../src/modules/matches/infrastructure/postgres/history-store.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { recoverReplies } from '../src/modules/monitoring/reply-recovery.ts';

const url = process.env.TEST_DATABASE_URL;
test('membership confirms only its own waiting queues and schedules one paced recovery', { skip: !url }, async t => {
  const schema = 'joined_' + randomUUID().replaceAll('-', '');
  const admin = createPool(url);
  const scoped = new URL(url);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(scoped.toString());
  t.after(async () => {
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const members = createMembershipStore(pool);
  const sources = new PostgresSources(pool);
  const queue = new DeferredReplies(pool);
  await pool.query(`
    INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('work-2',2),('work-3',3),('work-4',4);
    INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status,approval_requested_at)
      SELECT account,-telegram_user_id,'invite_hash','hidden_'||telegram_user_id,'awaiting_approval',now()
      FROM telegram_accounts;
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason)
      SELECT uid,-uid,n,8,NULL,'unresolved' FROM (VALUES (2,3),(3,137),(4,161)) v(uid,total),
      LATERAL generate_series(1,total) n;
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason)
      VALUES (3,-3,500,8,NULL,'before_join'),(3,-3,501,1,now()+interval '1 day','transient')`);
  const untouched = async () => (await pool.query('SELECT * FROM telegram_deferred_replies WHERE message_id>=500 ORDER BY message_id')).rows;
  const original = await untouched();
  const pending = await sources.list('',0);
  assert.equal(pending.length, 3);
  assert.ok(pending.every(r => r.accessStatus === 'awaiting_approval' && r.title === r.chatId));
  await members.replace('work-2','2',[{chatId:'-2',title:'Old',username:'',kind:'group'}],'2001-01-01T00:00:00Z');
  assert.deepEqual((await recoverReplies(pool,['work-2'])).summary['work-2'],{eligible:0,blocked:3});
  assert.equal(JSON.stringify(pending).includes('hidden_'), false);
  assert.equal((await sources.list('work-3',0))[0].replyReasons.unresolved,137);
  await members.replace('work-3','3',[]);
  assert.equal((await queue.due('3')).length,0);
  const group = id => ({ chatId: String(-id), title: 'Group '+id, username: '', kind: 'group' });
  await members.replace('work-3','3',[group(3)]);
  assert.equal((await queue.due('4')).length,0);
  const [joined] = await sources.list('work-3',0);
  assert.equal(joined.accessStatus,'');
  assert.equal(joined.recovering,137);
  assert.equal(joined.dueReplies,12);
  const [first] = await queue.due('3');
  await queue.settle('3',first,false);
  const snapshot = async () => (await pool.query('SELECT * FROM telegram_deferred_replies WHERE telegram_user_id=3 ORDER BY revision')).rows;
  const before = await snapshot();
  await members.replace('work-3','3',[{ ...group(3),title: 'Renamed' }]);
  await members.replace('work-3','3',[group(3)]);
  assert.deepEqual(await snapshot(),before);
  await members.replace('work-2','2',[group(2)]);
  await members.replace('work-4','4',[group(4)]);
  const rows = await sources.list('',0);
  assert.equal(rows.length,3);
  assert.equal(rows.reduce((sum,row) => sum+row.recovering,0),300);
  const slots = await pool.query(`SELECT count(*)::int n FROM telegram_deferred_replies
    WHERE attempts=8 AND retry_at IS NOT NULL GROUP BY telegram_user_id,retry_at`);
  assert.equal(Math.max(...slots.rows.map(r => r.n)),12);
  assert.deepEqual(await untouched(),original);
});

test('approval freezes preview and in-flight retries, then resumes the same 394 markers once', { skip: !url }, async t => {
  const schema = 'approval_' + randomUUID().replaceAll('-', '');
  const admin = createPool(url);
  const scoped = new URL(url);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(scoped.href);
  t.after(async () => {
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const history = createHistoryStore(pool);
  const queue = history.deferred;
  const members = createMembershipStore(pool);
  const chats = new Set(['-42']);
  await pool.query(`
    INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('waiting',7);
    INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status)
      VALUES ('waiting',-42,'username','public_test','failed');
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,last_reason,review_pending)
      SELECT 7,-42,n,CASE WHEN n<=328 THEN 8 ELSE 7 END,
        CASE WHEN n=394 THEN now() WHEN n>328 THEN now()+interval '4 hours' END,
        CASE WHEN n<=332 THEN 'unknown' ELSE 'unresolved' END,n<=328 FROM generate_series(1,394) n`);
  const previewStats = await new PostgresSources(pool).metrics();
  assert.equal(previewStats.overdueReplies,1);
  assert.equal(previewStats.overdueWithoutMembership,1);
  assert.equal(previewStats.unavailableReplies,0);
  const [preview] = (await history.snapshot('waiting','7',1)).visitors;
  const [stale] = await queue.due('7');
  assert.equal(stale.messageId,394);
  await pool.query("UPDATE telegram_join_targets SET status='awaiting_approval', approval_requested_at=now()");
  assert.deepEqual((await history.snapshot('waiting','7',1)).visitors, []);
  assert.equal(await history.eligible('waiting','7',preview),false);
  const snapshot = async () => (await pool.query('SELECT * FROM telegram_deferred_replies ORDER BY message_id')).rows;
  const blocked = new PostgresSources(pool);
  const stats = await blocked.metrics();
  assert.equal(stats.overdueReplies,0);
  assert.equal(stats.oldestSeconds,0);
  assert.equal(stats.awaitingApprovalReplies,394);
  const [waiting] = await blocked.list('',0);
  assert.equal(waiting.pending,394);
  assert.equal(waiting.recovering,0);
  assert.equal(waiting.dueReplies,0);
  assert.equal(waiting.nextReplyAt,'');
  const frozen = await snapshot();
  await queue.settle('7',stale,'access');
  assert.deepEqual(await queue.due('7',chats,chats,chats),[]);
  assert.deepEqual(await queue.due('7'),[]);
  await members.replace('waiting','7',[],'2000-01-01T00:00:00Z');
  assert.deepEqual(await snapshot(),frozen);
  const joined = [{ chatId: '-42', title: 'Group', username: '', kind: 'group' }];
  // The dialog can still be in a scan that began before the approval request.
  // Publishing it must not reschedule checks or allow a stale manual command.
  assert.equal(await members.replace('waiting','7',joined,'2001-01-01T00:00:00Z'),true);
  assert.deepEqual(await snapshot(),frozen);
  await assert.rejects(blocked.change({accountName:'waiting', userId:'7', chatId:'-42',
    revision:'0',action:'retry'}), {code:'ABORTED'});
  await members.replace('waiting','7',joined);
  const resumed = await snapshot();
  const after = new PostgresSources(pool);
  assert.equal((await after.metrics()).activeReplies,394);
  assert.equal((await after.deferred({accountName:'waiting',userId:'7',chatId:'-42'},0)).items[0].queueState,'active');
  assert.equal(await members.replace('waiting','7',[],'2001-01-01T00:00:00Z'),false);
  assert.equal((await new PostgresSources(pool).metrics()).activeReplies,394);
  assert.equal(resumed.length,394);
  assert.ok(resumed.every(item => !item.review_pending && item.retry_at && item.retry_at < new Date(Date.now()+3600000)));
  const due = await queue.due('7',undefined,undefined,chats);
  assert.equal(due.length,12);
  await queue.settle('7',stale,'access');
  assert.deepEqual(await snapshot(),resumed);
  for (const row of due) await queue.settle('7',row,true);
  const remaining = await snapshot();
  assert.equal(remaining.length,382);
  await members.replace('waiting','7',joined);
  assert.deepEqual(await snapshot(),remaining);
  // Let all remaining slots elapse without waiting for wall-clock time.
  await pool.query('UPDATE telegram_deferred_replies SET retry_at=now()');
  const processed = new Set(due.map(row => row.messageId));
  for (;;) {
    const batch = await queue.due('7',undefined,undefined,chats);
    if (!batch.length) break;
    for (const row of batch) {
      assert.ok(!processed.has(row.messageId));
      processed.add(row.messageId);
      await queue.settle('7',row,true);
    }
  }
  assert.equal(processed.size,394);
  assert.deepEqual(await snapshot(),[]);
});
