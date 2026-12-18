import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { PostgresSources } from '../src/modules/monitoring/postgres.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';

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
