import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { transaction } from '../src/db/pool.js';
import { dialogRange, historyKey } from '../src/modules/matches/domain/history-position.ts';
import { createHistoryStore } from '../src/modules/matches/infrastructure/postgres/history-store.ts';
import { createDiscussionStore } from '../src/modules/matches/infrastructure/postgres/discussion-store.js';
import { BacklogTrend, CollectionMetrics, measureCollection } from '../src/modules/monitoring/collection-metrics.ts';
import { publicationWindow } from '../src/modules/monitoring/comment-delivery.ts';

const userId = '9007199254740993';
const key = { userId, channelId: '-1000000000101', groupId: '-1000000000500' };
const thread = { ...key, postId: 87 };
const start = 1700000000;

test('040 publication window clips to process start, counts old threads and accepts late arrivals', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await upgradePool(t);
  await migrate(pool);
  await transaction(pool,async db => {
    const { rows: [{ now }] } = await db.query('SELECT now() AS now');
    const read = async minutes => (await publicationWindow(db, new Date(now.getTime()-minutes*60000)))(new Map());
    await db.query(`INSERT INTO captured_messages(account,chat_id,message_id,body,sent_at,first_detected_at,message_details)
      SELECT 'reader',-42,n,'sample',now()-age*interval '1 minute',now()-age*interval '1 minute'+lag*interval '1 millisecond',
        jsonb_build_object('discussion',jsonb_build_object('channelId','-42','postId',post))
      FROM (VALUES (1,90,1800000,1),(2,30,300000,2),(3,75,1800001,1),(4,91,5000,3),(5,29,1,4),
         (6,61,-1,5),(7,65,300001,6)) v(n,age,lag,post)`);
    const warming = await read(15);
    assert.deepEqual([warming.count,warming.partial,warming.fromAt],[0,true,'']);
    const part = await read(45);
    assert.deepEqual([part.count,part.partial,part.onTime],[1,true,1]);
    const all = await read(100);
    assert.deepEqual([all.count,all.partial,all.onTime,all.activeThreads,all.maximumMs],[4,false,3,3,1800001]);
    assert.deepEqual(all.late5m,{unknown:3,waiting:0,unchecked:0});
    assert.equal(all.late30m.unknown,1);
    await db.query(`INSERT INTO captured_messages(account,chat_id,message_id,body,sent_at,first_detected_at,message_details)
      VALUES ('reader',-42,8,'late',now()-interval '85 minutes',now(),'{"discussion":{"channelId":"-42","postId":1}}')`);
    const later = await read(100);
    assert.deepEqual([later.count,later.onTime,later.late30m.unknown,later.activeThreads],[5,3,2,3]);
  });
});

async function installPreviousSchema(pool, before='056_') {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name) && name < before).sort();
  const previous = {
    '056_': '055_match_sender.sql', '057_': '056_recent_discussions.sql',
    '058_': '057_collection_safety.sql', '059_': '058_collection_recovery.sql',
    '060_': '059_reply_archives.sql', '061_': '060_reply_schedule.sql',
    '063_': '062_group_access.sql', '064_': '063_comment_latency.sql',
    '065_': '064_discussion_hints.sql',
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

test('038 discussion hints reject invalid identity and counters before any query', async () => {
  const store = createDiscussionStore({});
  await assert.rejects(store.loadHints('0'), /Invalid discussion cache identity/);
  await assert.rejects(store.previousGroups('0'), /Invalid discussion cache identity/);
  await assert.rejects(store.saveHints('-1', []), /Invalid discussion cache identity/);
  const check = { ...key, checkedAt: Date.now(), nextAt: Date.now(), cursor: 123, comments: 1, requests: -1 };
  await assert.rejects(store.saveHints(userId, [check]), /Invalid discussion check/);
  await assert.rejects(store.saveHints(userId, [{ ...check, requests: 1, groupId: key.channelId }]), /Invalid discussion check/);
});

test('039 discussion hints reject invalid head and duration measurements before storage', async () => {
  const store = createDiscussionStore({});
  const check = { ...key, checkedAt: Date.now(), nextAt: Date.now(), cursor: 123, comments: 1, requests: 2 };
  for (const change of [{ topId: -1 }, { topId: 2 ** 31 }, { durationMs: 1.1 }, { rpcMs: -1 }, { rpcMs: NaN }]) {
    await assert.rejects(store.saveHints(userId, [{ ...check, ...change }]), /Invalid discussion check/);
  }
});

test('038 to 039 retains untimed observations and persists the measured head independently of history', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await upgradePool(t);
  await installPreviousSchema(pool, '065_');
  await seedPositions(pool);
  const now = Date.UTC(2026, 11, 28, 8, 45, 0, 123);
  t.mock.method(Date, 'now', () => now);
  const activity = { hour: Math.floor(now / 3_600_000), checks: 2, requests: 4, empty: 1, comments: 5 };
  const root = { rootId: 79, postId: 87, postDate: Math.floor(now / 1000) - 400 };
  await pool.query(`INSERT INTO telegram_discussion_hints
    (telegram_user_id,channel_id,group_id,position_id,checked_at,next_at,requests,comments,roots,activity)
    VALUES ($1,$2,$3,450,$4,$5,2,0,$6,$7)`,
  [userId, key.channelId, key.groupId, new Date(now - 60000), new Date(now), JSON.stringify([root]), JSON.stringify([activity])]);
  const before = await fullSnapshot(pool);
  await migrate(pool);
  await migrate(pool);
  const store = createDiscussionStore(pool);
  const old = (await store.loadHints(userId)).get(key.channelId);
  assert.deepEqual([old.cursor, old.topId, old.durationMs, old.rpcMs, old.checkedAt], [450, undefined, undefined, undefined, now - 60000]);
  assert.deepEqual(old.roots, [root]);
  assert.deepEqual(old.day, { checks: 2, requests: 4, empty: 1, comments: 5 });
  const sample = { channelId: key.channelId, groupId: key.groupId, checkedAt: now, nextAt: now + 30000,
    cursor: 450, topId: 950, requests: 3, comments: 2, durationMs: 3100, rpcMs: 154 };
  await store.saveHints(userId, [
    { ...sample, checkedAt: now - 30000, topId: 800, requests: 1, durationMs: 700, rpcMs: 0 },
    sample,
  ]);
  await store.saveHints(userId, [{ ...sample, checkedAt: now - 1000, topId: 1234, durationMs: 9999 }]);
  const reopened = createDiscussionStore(pool);
  const hint = (await reopened.loadHints(userId)).get(key.channelId);
  assert.deepEqual([hint.cursor, hint.topId, hint.durationMs, hint.rpcMs, hint.checkedAt], [450, 950, 3100, 154, now]);
  assert.deepEqual(hint.day, { checks: 4, requests: 8, empty: 1, comments: 9, durationMs: 3800,
    timedChecks: 2, rpcMs: 154, timedRequests: 4 });
  assert.deepEqual(hint.week, hint.day);
  assert.equal((await reopened.loadHints('71423')).size, 0);
  assert.deepEqual(await fullSnapshot(pool), before);
});

test('037 to 038 preserves authoritative positions and restores bounded discussion hints by Telegram user', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await upgradePool(t);
  await installPreviousSchema(pool, '064_');
  await seedPositions(pool);
  await pool.query(`UPDATE telegram_discussion_cursors SET recent_gaps='[{"floor":560,"before":630}]'`);
  const before = await fullSnapshot(pool);
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual(await fullSnapshot(pool), before);

  const hour = 3_600_000;
  let now = Date.UTC(2026, 11, 27, 8, 30, 0, 123);
  t.mock.method(Date, 'now', () => now);
  const store = createDiscussionStore(pool);
  assert.equal((await store.loadHints(userId)).size, 0);
  assert.deepEqual(await store.previousGroups(userId), new Map([[key.channelId, key.groupId]]));
  assert.deepEqual(await store.previousGroups('71423'), new Map());
  const check = (age, comments) => ({
    channelId: key.channelId, groupId: key.groupId, cursor: 800,
    checkedAt: now - age * hour, nextAt: now - age * hour + 120000, requests: 2, comments,
  });
  const postDate = Math.floor(now / 1000) - 86400;
  const root = { rootId: 91, postId: 80, postDate };
  const earlier = { ...check(23, 5), roots: [
    { ...root, accessHash: 'omit', protectedSource: false },
    { ...root, rootId: 92, postDate: postDate - 7 * 86400 },
    { ...root, rootId: 93, postDate: postDate + 2 * 86400 },
  ] };
  await store.saveHints(userId, [earlier, check(167, 1), check(24, 3), check(168, 99), check(-1, 100)]);
  const latest = check(0, 0);
  await Promise.all([store.saveHints(userId, [latest]), store.saveHints(userId, [latest])]);
  await store.saveHints(userId, [check(23, 90)]);
  await store.saveHints('71423', [check(0, 42), { ...check(0, 0), checkedAt: now - 5000 }]);
  const resumed = createDiscussionStore(pool);
  const hours = Array(24).fill(0);
  hours[8] = 3;
  hours[9] = 6;
  assert.deepEqual((await resumed.loadHints(userId)).get(key.channelId), {
    ...latest, roots: [root], day: { requests: 4, comments: 5, checks: 2, empty: 1 },
    week: { requests: 8, comments: 9, checks: 4, empty: 1 }, hours,
  });
  const other = (await resumed.loadHints('71423')).get(key.channelId);
  assert.equal(other.week.comments, 42);
  assert.deepEqual(other.day, { requests: 4, comments: 42, checks: 2, empty: 1 });
  assert.deepEqual(other.roots, []);

  now += hour;
  const roll = (await resumed.loadHints(userId)).get(key.channelId);
  assert.equal(roll.week.comments, 8);
  assert.equal(roll.day.comments, 0);
  await resumed.saveHints(userId, [{ ...check(0, 1), groupId: '-1000000000501', cursor: 3 }]);
  const moved = (await resumed.loadHints(userId)).get(key.channelId);
  assert.deepEqual([moved.groupId, moved.cursor, moved.week.checks, moved.roots], ['-1000000000501', 3, 1, []]);
  assert.deepEqual(await fullSnapshot(pool), before);
  now += 168 * hour;
  assert.equal((await resumed.loadHints(userId)).size, 0);

  const channels = Array.from({ length: 1025 }, (_, i) => ({
    ...check(0, 0), channelId: String(-i - 1), checkedAt: now - i,
  }));
  channels[0].roots = Array.from({ length: 40 }, (_, i) => ({
    rootId: i + 1, postId: i + 1, postDate: Math.floor(now / 1000) - i,
  }));
  await resumed.saveHints(userId, channels);
  const recent = await resumed.loadHints(userId);
  assert.equal(recent.size, 1024);
  assert.ok(!recent.has('-1025'));
  assert.deepEqual(recent.get('-1').roots, channels[0].roots.slice(0, 32));
  const count = await pool.query('SELECT count(*)::int AS n FROM telegram_discussion_hints WHERE telegram_user_id=$1', [userId]);
  assert.equal(count.rows[0].n, 1024);
});

test('036 backlog ETA needs five minutes of fresh observations and a shrinking queue', () => {
  const trend = new BacklogTrend();
  assert.deepEqual(trend.observe(30,0),{});
  assert.deepEqual(trend.observe(31,30000),{});
  assert.deepEqual(trend.observe(20,300000),{backlogDelta:-10,recoverySeconds:600});
  assert.deepEqual(trend.observe(32,330000),{backlogDelta:1});
  assert.deepEqual(trend.observe(1,900000),{});
});

test('035 to 036 preserves captures, gaps and retry positions and counts recent comments by channel', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await upgradePool(t);
  await installPreviousSchema(pool,'063_');
  await seedPositions(pool);
  await pool.query(`UPDATE telegram_discussion_cursors SET recent_gaps='[{"floor":560,"before":630}]';
    INSERT INTO captured_messages(account,chat_id,message_id,body,sent_at,first_detected_at,message_details)
    SELECT 'reader',-42,n,'sample',now()-(age+lag)*interval '1 second',now()-age*interval '1 second',
      jsonb_build_object('discussion',jsonb_build_object('channelId',channel))
    FROM (VALUES (1,10,1801,'a'),(2,2,3,'a'),(3,30,301,'b'),(4,700,901,'c'),
      (5,3500,2100,'d'),(6,82000,10,'e'),(7,88000,1,'f'),(8,60,3700,'g')) v(n,age,lag,channel)`);
  const snapshot = async () => [await fullSnapshot(pool),
    (await pool.query('SELECT * FROM captured_messages ORDER BY id')).rows];
  const before = await snapshot();
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual(await snapshot(),before);
  const stats = await measureCollection(pool);
  assert.equal(stats.comments5m.count,3);
  assert.equal(stats.comments5m.p50Ms,301000);
  assert.equal(stats.comments.count,5);
  assert.equal(stats.comments24h.count,6);
  assert.deepEqual([stats.onTimeComments, stats.measuredComments], [1, 6]);
  // Two detections in the last hour were sent before the fresh window.
  assert.equal(stats.freshComments.count, 4);
  assert.equal(stats.freshComments.onTime, 1);
  assert.deepEqual([stats.freshComments.p95Ms, stats.freshComments.p99Ms, stats.freshComments.maximumMs],
    [1801000, 1801000, 1801000]);
  assert.equal(stats.history.count,1);
  assert.deepEqual([stats.delayed5m,stats.delayed15m,stats.delayed30m],[3,2,1]);
  assert.throws(() => new CollectionMetrics(pool,'bad'), /SPEKTR_METRICS_SINCE/);
  const { rows: [{ cutoff }] } = await pool.query('SELECT first_detected_at AS cutoff FROM captured_messages WHERE message_id=1');
  const current = await new CollectionMetrics(pool,cutoff.toISOString()).read();
  assert.deepEqual([current.comments5m.count,current.comments.count,current.comments24h.count],[2,2,2]);
  assert.deepEqual([current.measuredComments,current.freshComments.count,current.freshComments.maximumMs],[2,1,3000]);
  assert.deepEqual([current.delayed5m,current.history],[0,null]);
  assert.deepEqual(await snapshot(),before);
});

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
    // Six missing, the unrelated seed, and an exhausted marker outside membership.
    assert.equal(metrics.unavailableReplies, 8);
    assert.equal(metrics.exhaustedReplies, 0);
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

// Synthetic 033 distribution. No Telegram text, credentials or real peer identifiers.
async function upgradePool(t) {
  const schema = 'schedule_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.href);
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options','-c search_path=' + schema);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  return pool;
}

function fullSnapshot(pool) {
  return Promise.all(['telegram_history_starts','telegram_history_cursors','telegram_discussion_cursors',
    'telegram_discussion_threads','telegram_collection_holds','telegram_deferred_replies','telegram_memberships',
    'telegram_membership_snapshots','telegram_join_targets','telegram_reply_archives'].map(async name =>
    (await pool.query('SELECT to_jsonb(t)::text FROM '+name+' t ORDER BY 1')).rows));
}

test('059 to 060 preserves 1060 markers and separates reviews, manual recovery and access', {
  skip: !process.env.TEST_DATABASE_URL,
}, async t => {
  const pool = await upgradePool(t);
  await installPreviousSchema(pool,'060_');
  await seedPositions(pool);
  await pool.query(`
    INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('reader',${userId});
    UPDATE telegram_membership_snapshots SET scan_started_at=now();
    INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status,created_at)
      VALUES ('reader',-43,'username','not_in_scan','joined',now()-interval '1 day'),
        ('reader',-44,'username','requires_approval','awaiting_approval',now());
    UPDATE telegram_discussion_cursors SET recent_gaps='[{"floor":560,"before":630}]';
    INSERT INTO telegram_collection_holds VALUES (${userId},'history:-42:0',1,901,1000,'empty_page',2,now()+interval '1 hour');
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,
      last_reason,root_message_id,safety_reviewed,edited,edit_pts,checked_at)
      SELECT ${userId}, CASE WHEN n BETWEEN 854 AND 1000 THEN -43 WHEN n BETWEEN 1001 AND 1003 THEN -44 ELSE -42 END,
        1000+n,8,NULL,
        CASE WHEN n<=641 THEN 'root_missing' WHEN n<=764 THEN 'root_unverified'
          WHEN n<=1003 THEN 'missing' WHEN n<=1046 THEN 'root_restricted' ELSE 'before_join' END,
        CASE WHEN n<=764 THEN 1+(n-1)%201 END, n>177, n<=437, CASE WHEN n<=437 THEN n END,now()-interval '1 hour'
      FROM generate_series(1,1060) n;
  `);
  const dump = () => fullSnapshot(pool);
  const before = await dump();
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual(await dump(),before);
  const { PostgresSources } = await import('../src/modules/monitoring/postgres.ts');
  const { recoverReplies } = await import('../src/modules/monitoring/reply-recovery.ts');
  const sources = new PostgresSources(pool);
  const metrics = await sources.metrics();
  assert.equal(metrics.exhaustedReplies,676);
  assert.equal(metrics.reviewWaitReplies,177);
  // A 033 client treats archivedReplies as a confirmed departure, even in a live chat.
  assert.equal(metrics.archivedReplies,0);
  assert.equal(metrics.archivedReplies+metrics.protectedReplies+metrics.beforeJoinReplies,57);
  assert.equal(metrics.protectedReplies,43);
  assert.equal(metrics.beforeJoinReplies,14);
  assert.equal(metrics.membershipMissingReplies,147);
  assert.equal(metrics.unavailableReplies,148); // includes one unrelated marker from seedPositions
  assert.equal(metrics.awaitingApprovalReplies,3);
  assert.equal(metrics.missingRoots,201);
  assert.equal(metrics.dependentReplies,764);
  const list = await sources.list('',0);
  const source = list.find(row=>row.chatId==='-42');
  assert.equal(source.archivedReplies,0);
  assert.equal(source.protectedReplies,43);
  assert.equal(source.beforeJoinReplies,14);
  assert.equal(source.pending,177);
  assert.equal(source.missingRoots,201);
  assert.equal(source.dependentReplies,764);
  assert.equal(list.find(row=>row.chatId==='-43').accessStatus,'membership_missing');
  const [item] = (await sources.deferred(source,1201)).items;
  assert.equal(item.relatedReplies,4);
  assert.equal(item.queueState,'exhausted');
  assert.equal(item.reviewAfter,'');
  const [wait] = (await sources.deferred(source,0)).items;
  assert.equal(wait.queueState,'review_wait');
  assert.ok(Date.parse(wait.reviewAfter)>Date.now());
  const [protectedItem] = (await sources.deferred(source,2003)).items;
  assert.equal(protectedItem.queueState,'archived_protected');
  assert.equal(protectedItem.retryAt,'');
  const plan = await recoverReplies(pool,['reader']);
  assert.deepEqual(plan.summary.reader,{eligible:676,blocked:384});
  assert.deepEqual(await dump(),before);
  await sources.change({...source,action:'retry'});
  const counts = await pool.query(`SELECT count(*)::int AS scheduled,
    count(*) FILTER(WHERE message_id<=1177 OR message_id>1853)::int AS wrong
    FROM telegram_deferred_replies WHERE attempts=8 AND retry_at IS NOT NULL`);
  assert.deepEqual(counts.rows,[{scheduled:676,wrong:0}]);
  const queue = createHistoryStore(pool).deferred;
  const chats = new Set(['-42','-43','-44']);
  const batch = await queue.due(userId,undefined,chats,chats);
  assert.equal(batch.length,12);
  assert.ok(batch.every(row=>row.chatId==='-42' && row.edited && row.editPts===row.messageId-1000));
  await pool.query(`UPDATE telegram_deferred_replies SET retry_at=now()
    WHERE chat_id IN (-43,-44) OR last_reason IN ('before_join','root_restricted')`);
  assert.deepEqual(await queue.due(userId,undefined,chats,chats),batch);
  const { createMembershipStore } = await import('../src/db/memberships.js');
  const members = createMembershipStore(pool);
  const groups = ['-42','-43'].map(chatId=>({chatId,title:'Group',username:'',kind:'group'}));
  await members.replace('reader',userId,groups);
  assert.equal((await new PostgresSources(pool).metrics()).membershipMissingReplies,0);
  const restored = await dump();
  await members.replace('reader',userId,groups);
  assert.deepEqual((await dump())[5],restored[5]);
});

test('034 to 035 only adds evidence and leases, preserving every original marker, hold and position twice',
  { skip: !process.env.TEST_DATABASE_URL }, async t => {
    const pool = await upgradePool(t);
    await installPreviousSchema(pool,'061_');
    await seedPositions(pool);
    await pool.query(`
      INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('reader',${userId});
      UPDATE telegram_membership_snapshots SET scan_started_at=now()-interval '10 min';
      INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status,created_at)
        SELECT 'reader',-100-n,'username','test_'||n,'joined',now()-interval '1 day'
        FROM generate_series(1,42) n;
      INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status,created_at)
        VALUES ('reader',-44,'username','requires_approval','awaiting_approval',now());
      UPDATE telegram_discussion_cursors SET recent_gaps='[{"floor":560,"before":630}]';
      INSERT INTO telegram_collection_holds VALUES (${userId},'history:-42:0',1,901,1000,'empty_page',2,now()+interval '1 hour');
      INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,
        last_reason,root_message_id,safety_reviewed,edited,edit_pts,checked_at)
        SELECT ${userId},CASE WHEN n<=153 THEN -101-n%2 ELSE -42 END,
          1000+n,CASE WHEN n<=680 THEN 8 ELSE 2 END,CASE WHEN n>680 THEN now()+interval '1 hour' END,
          'root_missing',1+(n-1)%110,n<=680,true,n,now()-interval '1 hour'
        FROM generate_series(1,1567) n;`);
    const before = await fullSnapshot(pool);
    assert.equal(before[5].length,1568);
    for (let pass=0; pass<2; pass++) {
      await migrate(pool);
      assert.deepEqual(await fullSnapshot(pool),before);
      const { rows } = await pool.query(`SELECT
        (SELECT count(*)::int FROM telegram_unavailable_groups WHERE status='membership_missing') AS groups,
        (SELECT count(*)::int FROM telegram_reply_diagnostics) AS leases,
        (SELECT count(*)::int FROM telegram_suspended_replies) AS suspended`);
      assert.deepEqual(rows,[{groups:42,leases:680,suspended:0}]);
    }
  });
