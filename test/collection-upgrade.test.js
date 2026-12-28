import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { transaction } from '../src/db/pool.js';
import { dialogRange, historyKey } from '../src/modules/matches/domain/history-position.ts';
import { createHistoryStore } from '../src/modules/matches/infrastructure/postgres/history-store.ts';
import { createDiscussionStore } from '../src/modules/matches/infrastructure/postgres/discussion-store.js';

const userId = '9007199254740993';
const key = { userId, channelId: '-1000000000101', groupId: '-1000000000500' };
const thread = { ...key, postId: 87 };
const start = 1700000000;

async function installPreviousSchema(pool, before='056_') {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name) && name < before).sort();
  const previous = {
    '056_': '055_match_sender.sql', '057_': '056_recent_discussions.sql',
    '058_': '057_collection_safety.sql', '059_': '058_collection_recovery.sql',
  };
  assert.equal(names.at(-1), previous[before]);
  await transaction(pool, async client => {
    await client.query('CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of names) {
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [name]);
    }
  });
}

async function seedPositions(pool) {
  await pool.query(`
    INSERT INTO telegram_history_starts (telegram_user_id, started_at, last_history_chat, last_discussion_id)
      VALUES (${userId}, to_timestamp(${start}), -42, ${key.channelId});
    INSERT INTO telegram_history_cursors (telegram_user_id, chat_id, topic_id, cursor)
      VALUES (${userId}, -42, 0, 901), (${userId}, -43, 1, 702), (${userId}, -43, 51, 804);
    INSERT INTO telegram_membership_snapshots VALUES ('reader', ${userId}, now());
    INSERT INTO telegram_memberships (account, chat_id, title, username, kind, monitoring_started_at)
      VALUES ('reader', -42, 'Group', '', 'group', to_timestamp(${start + 2}));
    INSERT INTO telegram_discussion_cursors
      (telegram_user_id, channel_id, group_id, cursor, started_at, rotation_offset, last_thread_id)
      VALUES (${userId}, ${key.channelId}, ${key.groupId}, 450, to_timestamp(${start + 3}), 99, 87),
             (71423, ${key.channelId}, ${key.groupId}, 0, to_timestamp(${start + 5}), 0, NULL);
    INSERT INTO telegram_discussion_threads (telegram_user_id, channel_id, group_id, post_id, cursor)
      VALUES (${userId}, ${key.channelId}, ${key.groupId}, 87, 321),
             (${userId}, ${key.channelId}, ${key.groupId}, 89, 399);
    INSERT INTO telegram_deferred_replies (telegram_user_id, chat_id, message_id, attempts, edit_pts)
      VALUES (${userId}, ${key.groupId}, 411, 2, 777);
  `);
}

async function snapshot(pool, includeRecent = false) {
  const tables = ['telegram_history_starts', 'telegram_history_cursors', 'telegram_memberships',
    'telegram_discussion_cursors', 'telegram_discussion_threads', 'telegram_deferred_replies'];
  return Promise.all(tables.map(async name => (await pool.query(`
    SELECT (to_jsonb(t) ${includeRecent ? '' : "- 'recent_floor' - 'recent_top' - 'recent_before'"} - 'recent_gaps' - 'safety_reviewed')::text AS data
    FROM ${name} t ORDER BY 1`)).rows));
}

test('055 to 056 preserves collection positions, resumes and survives a second startup', {
  skip: !process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to run the upgrade test',
}, async t => {
  const schema = 'upgrade_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.toString());
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.toString());
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  await installPreviousSchema(pool);
  await seedPositions(pool);
  const previous = await snapshot(pool);
  await migrate(pool);
  assert.deepEqual(await snapshot(pool), previous);
  const history = createHistoryStore(pool);
  const state = await history.snapshot('reader', userId, start + 999);
  assert.equal(state.startedAt, start);
  assert.equal(state.starts.get('-42'), start + 2);
  assert.equal(state.lastHistoryChat, '-42');
  assert.equal(state.lastDiscussionId, key.channelId);
  const inbox = { topMessage: 902, readInboxMaxId: 902, unreadCount: 0 };
  assert.deepEqual(dialogRange(inbox, historyKey('-42'), state), { cursor: 901, top: 902 });
  assert.equal(state.cursors.get(historyKey('-43', 1)), 702);
  assert.equal(state.cursors.get(historyKey('-43', 51)), 804);

  const store = createDiscussionStore(pool);
  const original = { cursor: 450, startedAt: start + 3, offsetId: 99 };
  assert.deepEqual(await store.open(key, start + 999), original);
  assert.equal(await store.threadPosition(key), 87);
  assert.deepEqual(await store.threadCursors({ ...key, postIds: [87, 89] }), new Map([[87, 321], [89, 399]]));
  const recent = { floor: 450, top: 990, before: 691 };
  await store.saveRecent(key, recent);
  assert.deepEqual(await snapshot(pool), previous);

  await history.advance(userId, '-42', 0, 902);
  await store.advance({ ...key, cursor: 451 });
  await store.advanceThread({ ...thread, cursor: 322 });
  const resumed = await snapshot(pool);
  await migrate(pool);
  assert.deepEqual(await snapshot(pool), resumed);
  const reopened = createDiscussionStore(pool);
  assert.deepEqual(await reopened.open(key), { ...original, cursor: 451, recent });
  assert.deepEqual(await reopened.open({ ...key, userId: '71423' }), { cursor: 0, startedAt: start + 5, offsetId: 0 });
  assert.equal((await reopened.threadCursors({ ...key, postIds: [87] })).get(87), 322);
  const next = await createHistoryStore(pool).snapshot('reader', userId, start + 999);
  assert.equal(next.cursors.get(historyKey('-42')), 902);
});

test('056 to 057 preserves outstanding intervals and isolates retries across restarts and identities',
  {skip:!process.env.TEST_DATABASE_URL}, async t=>{
    const schema='safety_'+randomUUID().replaceAll('-','');
    const url=new URL(process.env.TEST_DATABASE_URL);
    const admin=createPool(url.toString());
    await admin.query('CREATE SCHEMA '+schema);
    url.searchParams.set('options','-c search_path='+schema);
    const pool=createPool(url.toString());
    t.after(async()=>{
      await pool.end();
      try {await admin.query('DROP SCHEMA '+schema+' CASCADE');} finally {await admin.end();}
    });
    await installPreviousSchema(pool,'057_');
    await seedPositions(pool);
    await pool.query('UPDATE telegram_discussion_cursors SET recent_floor=450,recent_top=980,recent_before=700 WHERE telegram_user_id=$1',[userId]);
    await pool.query('INSERT INTO telegram_history_starts (telegram_user_id,started_at) VALUES (71423,to_timestamp($1))',[start]);
    // Include the entire 056 reverse range, including the second identity's zeros.
    const before=await snapshot(pool,true);
    await migrate(pool);
    assert.deepEqual(await snapshot(pool,true),before);
    await migrate(pool);
    assert.deepEqual(await snapshot(pool,true),before);
    const state=await createDiscussionStore(pool).open(key);
    assert.deepEqual(state.recent,{floor:450,top:980,before:700});
    const history=createHistoryStore(pool);
    const scope=async id=>(await createHistoryStore(pool).snapshot('reader',id,start)).boundaries.scope('d:1:1:0',start,450);
    await (await scope(userId)).defer('empty');
    await migrate(pool);
    assert.equal((await scope(userId)).paused.reason,'empty');
    assert.equal((await scope('71423')).paused,undefined);
    await (await scope(userId)).resolve();
    assert.equal((await scope(userId)).paused,undefined);
    await assert.rejects(history.advance(userId,'-42',0,999,900));
    await assert.rejects(createDiscussionStore(pool).advanceThread({...thread,cursor:999},300));
    assert.deepEqual((await createDiscussionStore(pool).open(key)),state);
    assert.deepEqual(await snapshot(pool,true),before);
    const next=createDiscussionStore(pool);
    await history.advance(userId,'-42',0,902,901);
    await history.advance(userId,'-43',51,805,804);
    await next.advance({...key,cursor:451},450);
    await next.advanceThread({...thread,cursor:322},321);
    const partial={...state.recent,before:600};
    await next.saveRecent(key,partial,state.recent);
    const resumed=await snapshot(pool,true);
    await migrate(pool);
    assert.deepEqual(await snapshot(pool,true),resumed);
    const reopened=createDiscussionStore(pool);
    assert.deepEqual(await reopened.open(key),{...state,cursor:451,recent:partial});
    assert.equal(await reopened.threadPosition(key),87);
    assert.deepEqual(await reopened.threadCursors({...key,postIds:[87,89]}),new Map([[87,322],[89,399]]));
    const current=await createHistoryStore(pool).snapshot('reader',userId,start+100);
    assert.equal(current.cursors.get(historyKey('-42')),902);
    assert.equal(current.cursors.get(historyKey('-43',51)),805);
    assert.equal(current.cursors.get(historyKey('-43',1)),702);
  });

test('057 to 058 keeps active holds, positions and reverse gaps and measures delivery',
  {skip:!process.env.TEST_DATABASE_URL}, async t=>{
    const schema='safety_'+randomUUID().replaceAll('-','');
    const url=new URL(process.env.TEST_DATABASE_URL);
    const admin=createPool(url.toString());
    await admin.query('CREATE SCHEMA '+schema);
    url.searchParams.set('options','-c search_path='+schema);
    const pool=createPool(url.toString());
    t.after(async()=>{
      await pool.end();
      try {await admin.query('DROP SCHEMA '+schema+' CASCADE');} finally {await admin.end();}
    });
    await installPreviousSchema(pool,'058_');
    await seedPositions(pool);
    await pool.query(`UPDATE telegram_discussion_cursors SET recent_gaps='[{"floor":560,"before":630}]'`);
    await pool.query("INSERT INTO telegram_collection_holds VALUES ($1,'history:-42:0',1,901,1000,'empty_page',2,now()-interval '1 minute')",[userId]);
    const before=await snapshot(pool,true);
    await migrate(pool);
    await migrate(pool);
    assert.deepEqual(await snapshot(pool,true),before);
    const history=createHistoryStore(pool);
    const row=(await history.snapshot('reader',userId,start)).boundaries;
    assert.equal(row.due()[0].attempt,2);
    const {PostgresSources}=await import('../src/modules/monitoring/postgres.ts');
    await pool.query(`INSERT INTO captured_messages (account,chat_id,message_id,body,sent_at,message_details)
      VALUES ('reader',-42,1,'sample',now()-interval '2 seconds','{}'),
      ('reader',-42,2,'sample',now()-interval '90 seconds','{"discussion":{}}'),
      ('reader',-42,3,'sample',now()-interval '1 day','{"discussion":{}}')`);
    const metrics=await new PostgresSources(pool).metrics();
    assert.equal(metrics.messages.p50Ms,2000);
    assert.equal(metrics.comments.p90Ms,90000);
    assert.equal(metrics.history.count,1);
    assert.equal(metrics.overdueHolds,1);
    const stale=row.scope('history:-42:0',1,901);
    await (await history.snapshot('reader',userId,start)).boundaries.scope('history:-42:0',1,901).defer('empty_page');
    await stale.resolve();
    assert.equal((await history.snapshot('reader',userId,start)).boundaries.scope('history:-42:0',1,901).paused.attempt,3);
  });

test('058 to 059 separates archived, awaiting and inaccessible replies without rewriting any queue or cursor',
  { skip: !process.env.TEST_DATABASE_URL }, async t => {
    const schema = 'archives_' + randomUUID().replaceAll('-', '');
    const url = new URL(process.env.TEST_DATABASE_URL);
    const admin = createPool(url.href);
    await admin.query('CREATE SCHEMA ' + schema);
    url.searchParams.set('options', '-c search_path=' + schema);
    const pool = createPool(url.href);
    t.after(async () => {
      await pool.end();
      try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
    });
    await installPreviousSchema(pool, '059_');
    await seedPositions(pool);
    await pool.query(`
      UPDATE telegram_discussion_cursors SET recent_gaps='[{"floor":560,"before":630}]';
      INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('reader',${userId}), ('other',12);
      INSERT INTO telegram_membership_snapshots(account,telegram_user_id,synced_at) VALUES ('other',12,now());
      UPDATE telegram_membership_snapshots SET scan_started_at=now()-interval '11 days' WHERE account='reader';
      INSERT INTO telegram_memberships(account,chat_id,title,username,kind)
        VALUES ('reader',-51,'Scan from before cleanup','','group');
      INSERT INTO telegram_cleanup_runs(account,status,verified,finished_at)
        VALUES ('reader','succeeded',true,now()-interval '10 days'), ('other','partial',false,now());
      INSERT INTO telegram_cleanup_dialogs(cleanup_id,peer_id,kind,status)
        SELECT id,peer,'supergroup','left' FROM telegram_cleanup_runs CROSS JOIN unnest(ARRAY[-51,-52]) peer;
      WITH previous AS (
        INSERT INTO telegram_cleanup_runs(account,status,verified,finished_at)
          VALUES ('reader','succeeded',true,now()-interval '15 days') RETURNING id
      )
      INSERT INTO telegram_cleanup_dialogs(cleanup_id,peer_id,kind,status) SELECT id,-42,'supergroup','left' FROM previous;
      INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status,approval_requested_at)
        VALUES ('reader',-52,'username','awaiting_test','awaiting_approval',now());
      INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,last_reason,retry_at,edited,edit_pts)
        SELECT ${userId},chat,n,7,'access',now()-interval '9 days',true,100+n
        FROM (VALUES (-51,65),(-52,35),(-53,6)) groups(chat,amount), LATERAL generate_series(1,amount) n;
      INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,last_reason,retry_at)
        VALUES (12,-51,1,8,'missing',NULL),(${userId},-42,1,1,'missing',now()-interval '30 seconds');
      INSERT INTO telegram_collection_holds VALUES (${userId},'history:-42:0',1,901,1000,'empty_page',2,now()+interval '1 hour');
    `);
    const dump = async () => Promise.all(['telegram_history_starts','telegram_history_cursors',
      'telegram_discussion_cursors','telegram_discussion_threads','telegram_collection_holds',
      'telegram_deferred_replies','telegram_memberships','telegram_join_targets'].map(async table =>
      (await pool.query('SELECT to_jsonb(t)::text FROM ' + table + ' t ORDER BY 1')).rows));
    const before = await dump();
    await migrate(pool);
    await migrate(pool);
    assert.deepEqual(await dump(), before);
    const { PostgresSources } = await import('../src/modules/monitoring/postgres.ts');
    const sources = new PostgresSources(pool);
    const metrics = await sources.metrics();
    assert.equal(metrics.archivedReplies, 65);
    assert.equal(metrics.awaitingApprovalReplies, 35);
    assert.equal(metrics.unavailableReplies, 7); // six and the unrelated seeded reply
    assert.equal(metrics.exhaustedReplies, 1);
    assert.equal(metrics.activeReplies, 1);
    assert.equal(metrics.overdueReplies, 1);
    assert.ok(metrics.oldestSeconds >= 30 && metrics.oldestSeconds < 120);
    await pool.query("INSERT INTO telegram_source_modes(account,telegram_user_id,chat_id,mode) VALUES ('reader',$1,-42,'off')",[userId]);
    const paused = await new PostgresSources(pool).metrics();
    assert.equal(paused.pausedReplies,1);
    assert.equal(paused.overdueReplies,0);
    assert.equal(paused.oldestSeconds,0);
    const archive = (await sources.list('reader',0)).find(row => row.chatId==='-51');
    assert.equal(archive.accessStatus,'archived');
    assert.equal(archive.archivedReplies,65);
    assert.equal(archive.pending + archive.dueReplies + archive.exhausted,0);
    const [entry] = (await sources.deferred(archive,0)).items;
    assert.equal(entry.queueState,'archived');
    assert.equal(entry.retryAt,'');
    const queue = createHistoryStore(pool).deferred;
    const readable = new Set(['-51','-52']);
    assert.deepEqual(await queue.due(userId,undefined,readable,readable),[]);
    assert.equal(await queue.nextDelay(userId,readable),undefined);
    const { createMembershipStore } = await import('../src/db/memberships.js');
    const memberships = createMembershipStore(pool);
    const chats = [{chatId:'-51',title:'Returning',kind:'group',username:''}];
    // A second name holding a stale snapshot of the same Telegram user is not the owner.
    await memberships.replace('other',userId,chats);
    assert.equal((await pool.query('SELECT count(*) FROM telegram_reply_archives')).rows[0].count,'1');
    assert.ok(!(await sources.list('other',0)).some(row => row.userId===userId));
    await assert.rejects(sources.change({accountName:'other', userId, chatId:'-51', revision:'0', action:'retry'}),
      { code: 'ABORTED' });
    await memberships.replace('other','12',chats);
    await memberships.replace('reader',userId,chats,'2020-01-01T00:00:00Z');
    assert.equal((await pool.query('SELECT count(*) FROM telegram_reply_archives')).rows[0].count,'1');
    await memberships.replace('reader',userId,chats);
    assert.equal((await pool.query('SELECT count(*) FROM telegram_reply_archives')).rows[0].count,'0');
    const due = await queue.due(userId,undefined,readable,readable);
    assert.equal(due.length,12);
    assert.ok(due.every(item => item.chatId==='-51' && item.attempts===7 && item.edited && item.editPts===100+item.messageId));
    const resumed = await dump();
    await memberships.replace('reader',userId,chats);
    assert.deepEqual(await dump(),resumed);
  });
