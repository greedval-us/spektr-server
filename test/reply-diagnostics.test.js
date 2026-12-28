import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { createPool, migrate } from '../src/db/index.js';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { createDiscussionUpdates } from '../src/modules/matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../src/modules/matches/infrastructure/telegram/incoming-messages.js';
import { retryReplies } from '../src/modules/matches/infrastructure/telegram/retry-replies.ts';

const db = { skip: !process.env.TEST_DATABASE_URL };
const group = new Api.Channel({ id: 777n, accessHash: 7n, megagroup: true, date: 1 });
const chatId = utils.getPeerId(group);
const members = new Set([chatId]);
const due = queue => queue.due('7', undefined, members, members);

async function previous(t) {
  const schema = 'diagnostics_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = createPool(url.href);
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
  });
  const directory = new URL('../migrations/', import.meta.url);
  await pool.query('CREATE TABLE schema_migrations (filename text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
  for (const name of (await readdir(directory)).filter(n => n.endsWith('.sql') && n < '061_').sort()) {
    await pool.query(await readFile(new URL(name, directory), 'utf8'));
    await pool.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [name]);
  }
  await pool.query(`
    INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('reader',7);
    INSERT INTO telegram_history_starts(telegram_user_id) VALUES (7);
    INSERT INTO telegram_membership_snapshots(account,telegram_user_id,synced_at) VALUES ('reader',7,now());
    INSERT INTO telegram_memberships(account,chat_id,title,username,kind) VALUES ('reader',${chatId},'Group','','group');
    INSERT INTO telegram_history_cursors(telegram_user_id,chat_id,topic_id,cursor) VALUES (7,${chatId},0,9999)`);
  return pool;
}

test('060 upgrade preserves exhausted edits and schedules one member-only diagnosis per revision', db, async t => {
  const pool = await previous(t);
  await pool.query(`
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,
      last_reason,root_message_id,safety_reviewed,edited,edit_pts,checked_at,check_result)
      SELECT 7,${chatId},1000+n,8,CASE WHEN n=684 THEN now()+interval '1 day' END,
        CASE WHEN n<=459 THEN 'root_missing' WHEN n=681 THEN 'root_restricted'
             WHEN n=682 THEN 'before_join' ELSE 'missing' END,
        CASE WHEN n<=459 THEN 1+(n-1)%153 END,n<>683,true,n,now()-interval '1 hour','message_missing'
      FROM generate_series(1,684) n`);
  const dump = async () => (await pool.query('SELECT to_jsonb(q)::text FROM telegram_deferred_replies q ORDER BY message_id')).rows;
  const before = await dump();
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual(await dump(),before);
  const queue = new DeferredReplies(pool);
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM telegram_reply_diagnostics')).rows[0].n;
  assert.equal(await count(),680);
  assert.deepEqual(await queue.due('7',undefined,new Set(),members),[]);
  assert.deepEqual(await queue.due('7',undefined,members,new Set()),[]);
  await pool.query("UPDATE telegram_membership_snapshots SET telegram_user_id=8");
  assert.deepEqual(await due(queue),[]);
  await pool.query("UPDATE telegram_membership_snapshots SET telegram_user_id=7");
  await pool.query(`INSERT INTO telegram_reply_archives VALUES(7,${chatId},now())`);
  assert.deepEqual(await due(queue),[]);
  await pool.query('DELETE FROM telegram_reply_archives');
  const claims = await Promise.all([due(queue),due(new DeferredReplies(pool))]);
  const batch = claims.flat();
  assert.deepEqual(batch.map(r=>r.messageId),[1001,1154,1307]);
  assert.ok(batch.every(r=>r.diagnostic && r.edited && r.editPts===r.messageId-1000 && r.attempts===8));
  for (const item of batch) await queue.settle('7',item,'root_missing',{ stage:'root', result:'thread_missing', rootId:1 });
  await queue.settle('7',batch[0],true); // a late result cannot consume an unresolved marker
  assert.equal(await count(),677);
  await migrate(pool);
  const next = await due(new DeferredReplies(pool));
  assert.deepEqual(next.map(r=>r.messageId),[1002,1155,1308]);
  await queue.enqueue('7',{ chatId, messageId:1002, edited:true, editPts:4000 });
  await queue.settle('7',next[0],true);
  assert.equal((await queue.due('7'))[0].editPts,4000);
  const saved = (await pool.query('SELECT * FROM telegram_deferred_replies WHERE message_id=1001')).rows[0];
  assert.equal(saved.check_result,'thread_missing');
  assert.equal(saved.retry_at,null);
  assert.equal(saved.attempts,8);
  assert.equal(saved.edit_pts,1);
  assert.equal((await pool.query('SELECT cursor FROM telegram_history_cursors')).rows[0].cursor,9999);
});

test('interrupted diagnoses stay member-only and resume with fresh revisions, respecting root cooldown', db, async t => {
  const pool = await previous(t);
  await pool.query(`
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,
      last_reason,root_message_id,safety_reviewed,checked_at)
      SELECT 7,${chatId},n,8,NULL,'root_missing',40,true,now() FROM generate_series(61,64) n`);
  await migrate(pool);
  const queue = new DeferredReplies(pool);
  assert.deepEqual(await due(queue),[]);
  const age = () => pool.query(`
    UPDATE telegram_deferred_replies SET checked_at=now()-interval '6 minutes';
    UPDATE telegram_reply_diagnostics SET available_at=now()-interval '1 minute'`);
  await age();
  const old = await due(queue);
  assert.equal(old.length,4);
  await queue.recordLimit('7',old[0],{stage:'message',result:'limited',rpc:'FLOOD_WAIT_60'});
  await queue.settle('7',old[1],'transient',{stage:'message',result:'timeout'});
  await pool.query(`INSERT INTO chat_capture_settings(account,telegram_user_id,chat_id,paused)
    VALUES ('reader',7,${chatId},true)`);
  await queue.settle('7',old[2],true);
  await pool.query('DELETE FROM chat_capture_settings');
  assert.deepEqual(await due(queue),[]);
  await age();
  assert.deepEqual(await queue.due('7',undefined,new Set(),members),[]);
  const resumed = await due(new DeferredReplies(pool));
  assert.equal(resumed.length,4);
  await queue.settle('7',old[0],true);
  assert.equal((await pool.query('SELECT 1 FROM telegram_deferred_replies')).rowCount,4);
  const calls = [];
  const saved = [];
  const entry = { name:'reader', userId:'7', discussions:createDiscussionUpdates() };
  const handler = createMessageHandler({ shouldRead:()=>true, isStopping:()=>false, onMessage:async row=>saved.push(row) });
  const peerId = utils.getPeer(group);
  await retryReplies({
    userId:'7', account:'reader', store:{ deferred:queue }, due:resumed, canRead:()=>true,
    readable:new Map([[chatId,group]]), snapshot:{ startedAt:1, visitors:[] },
    requestsFor:()=>({ request:fn=>fn() }),
    processMessage:(...args)=>handler.processMessage(entry,...args),
    client:{ getMessages:async (_, { ids })=>{
      calls.push(ids);
      return ids.map(id=>new Api.Message({ id, peerId, date:10, message:'ordinary',
        ...(id!==40 && { replyTo:new Api.MessageReplyHeader({ replyToMsgId:40 }) }) }));
    } },
  });
  assert.deepEqual(calls,[[61,62,63,64],[40]]);
  assert.deepEqual(saved.map(row=>row.messageId),['61','62','63','64']);
  assert.ok(saved.every(row=>!row.details.discussion));
  assert.equal((await pool.query('SELECT 1 FROM telegram_reply_diagnostics')).rowCount,0);
  assert.deepEqual(await due(queue),[]);
});

test('only a repeated message miss archives an edit, preserving the marker and captured body', db, async t => {
  const pool = await previous(t);
  await pool.query(`
    INSERT INTO captured_messages(account,chat_id,message_id,body,sent_at)
      VALUES ('reader',${chatId},61,'recorded',now());
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,
      last_reason,safety_reviewed,edited,edit_pts,checked_at,check_stage,check_result)
      SELECT 7,${chatId},n,8,NULL,CASE WHEN n=62 THEN 'root_missing' ELSE 'missing' END,
        true,true,100+n,now()-interval '1 day',CASE WHEN n=62 THEN 'root' ELSE 'message' END,
        CASE WHEN n=62 THEN 'thread_missing' ELSE 'message_missing' END FROM generate_series(61,64) n`);
  await migrate(pool);
  const queue = new DeferredReplies(pool);
  const batch = await due(queue);
  const prior = (await pool.query('SELECT to_jsonb(q)::text AS item FROM telegram_deferred_replies q WHERE message_id=61')).rows[0];
  const calls = [];
  await retryReplies({
    userId:'7', account:'reader', store:{ deferred:queue }, due:batch, canRead:()=>true,
    readable:new Map([[chatId,group]]), snapshot:{ startedAt:1, visitors:[] },
    requestsFor:()=>({ request:fn=>fn() }),
    processMessage:async()=>assert.fail('no readable message was returned'),
    client:{ getMessages:async (_, query)=>{
      calls.push(query);
      return query.ids ? [new Api.Message({ id:63, peerId:utils.getPeer(group), date:0 })]
        : [new Api.Message({ id:64, peerId:new Api.PeerChannel({ channelId:999n }), date:10 })];
    } },
  });
  assert.deepEqual(calls,[{ids:[61,62,63,64]},{limit:4,offsetId:65}]);
  assert.deepEqual((await pool.query('SELECT to_jsonb(item)::text AS item FROM telegram_unavailable_messages')).rows,[prior]);
  assert.deepEqual((await pool.query('SELECT body FROM captured_messages')).rows,[{body:'recorded'}]);
  assert.deepEqual((await pool.query('SELECT message_id,check_result FROM telegram_deferred_replies ORDER BY message_id')).rows,[
    {message_id:62,check_result:'message_missing'},
    {message_id:63,check_result:'message_unverified'},
    {message_id:64,check_result:'message_unverified'},
  ]);
  assert.deepEqual(await due(queue),[]);
  await queue.enqueue('7',{ chatId, messageId:61, edited:true, editPts:222 });
  await queue.settle('7',batch[0],'missing',{stage:'message',result:'message_missing'});
  assert.equal((await due(queue))[0].editPts,222);
  assert.equal((await pool.query('SELECT 1 FROM telegram_unavailable_messages')).rowCount,1);
});

test('a deferred diagnosis preserves the first miss and releases the next batch', db, async t => {
  const pool = await previous(t);
  await pool.query(`
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,retry_at,
      last_reason,safety_reviewed,edited,edit_pts,checked_at,check_stage,check_result)
      SELECT 7,${chatId},n,8,NULL,'missing',true,true,n,now()-interval '1 day','message','message_missing'
      FROM generate_series(61,65) n`);
  await migrate(pool);
  const queue = new DeferredReplies(pool);
  const batch = await due(queue);
  assert.equal(batch.length,4);
  const stamp = async () => (await pool.query(`SELECT message_id, check_result, checked_at, edit_pts
    FROM telegram_deferred_replies WHERE message_id<=64 ORDER BY message_id`)).rows;
  const prior = await stamp();
  await queue.recordLimit('7',batch[0],{stage:'message',result:'limited',rpc:'FLOOD_WAIT_30'});
  await queue.settle('7',batch[1],'transient',{stage:'message',result:'timeout',rpc:'TIMEOUT'});
  await queue.settle('7',batch[2],'transient',{stage:'message',result:'history_deferred'});
  assert.deepEqual(await due(queue),[]); // still processing the fourth item
  await queue.settle('7',batch[3],null,{stage:'access',result:'paused'});
  await queue.settle('7',batch[0],true); // late result after release
  assert.deepEqual(await stamp(),prior);
  const next = await due(queue);
  assert.deepEqual(next.map(row=>row.messageId),[65]);
  await queue.settle('7',next[0],true);
  await pool.query("UPDATE telegram_reply_diagnostics SET available_at=now()-interval '1 minute'");
  const resumed = await due(queue);
  for (const item of resumed) await queue.settle('7',item,'missing',{stage:'message',result:'message_missing'});
  assert.equal((await pool.query('SELECT FROM telegram_unavailable_messages')).rowCount,4);
});

test('wrong IDs, ambiguous duplicates and malformed results cannot establish absence', async () => {
  const peerId = utils.getPeer(group);
  const foreign = new Api.PeerChannel({ channelId:999n });
  const valid = new Api.Message({id:61,peerId,date:10});
  for (const [direct,history] of [
    [[new Api.Message({id:99,peerId,date:10})],[]],
    [[new Api.MessageEmpty({id:61,peerId:foreign})],[]],
    [[{id:61}],[]],
    [[valid,new Api.Message({id:61,peerId,date:11})],[]],
    [[],[new Api.Message({id:59,peerId:foreign,date:10})]],
    [[],[valid,new Api.Message({id:61,peerId,date:11})]],
  ]) {
    const checks = [];
    await retryReplies({
      userId:'7',account:'reader',readable:new Map([[chatId,group]]),canRead:()=>true,
      due:[{chatId,messageId:61,revision:'1',diagnostic:true,attempts:8}],
      snapshot:{startedAt:1,visitors:[]},requestsFor:()=>({request:fn=>fn()}),
      store:{deferred:{settle:async(_,item,outcome,check)=>checks.push(check.result)}},
      processMessage:async()=>assert.fail('ambiguous message'),
      client:{getMessages:async(_,query)=>query.ids ? direct : history},
    });
    assert.deepEqual(checks,['message_unverified']);
  }
});

test('mixed visitor pages cannot fetch member-only diagnostic IDs', async () => {
  const visitor = new Api.Channel({id:group.id,accessHash:7n,left:true,megagroup:true,date:1});
  const peerId = utils.getPeer(visitor);
  const ids = [], outcomes = [];
  await retryReplies({
    userId:'7',account:'reader',readable:new Map(),canRead:()=>true,
    due:[{chatId,messageId:61,revision:'1'}, {chatId,messageId:62,revision:'2',diagnostic:true,attempts:8}],
    snapshot:{startedAt:1,cursors:new Map(),visitors:[{id:'1',chatId,kind:'invite_hash',value:'test',since:1}]},
    requestsFor:()=>({ request:fn=>fn(), invoke:async()=>new Api.ChatInvitePeek({
      chat:visitor,expires:Math.floor(Date.now()/1000)+60,
    }) }),
    store:{eligible:async()=>true,deferred:{ settle:async(_,item,outcome)=>outcomes.push(outcome) }},
    processMessage:async()=>{},
    client:{getMessages:async(_,query)=>{
      ids.push(...query.ids);
      return query.ids.map(id=>new Api.Message({id,peerId,date:10}));
    }},
  });
  assert.deepEqual(ids,[61]);
  assert.deepEqual(outcomes,[true,null]);
});
