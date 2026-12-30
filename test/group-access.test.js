import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Api, utils } from 'teleproto';
import { createPool, migrate } from '../src/db/index.js';
import { createMembershipStore } from '../src/db/memberships.js';
import { createCleanupStore } from '../src/modules/sessions/infrastructure/postgres/cleanup.js';
import { createTelegramErrorRecorder } from '../src/modules/sessions/infrastructure/postgres/telegram-errors.js';
import { createSessionErrorReader } from '../src/modules/sessions/infrastructure/postgres/session-errors.js';
import { tagPeerFailure, rpcPeer } from '../src/telegram/rpc-peer.ts';
import { AccessRegistry } from '../src/modules/monitoring/access-registry.ts';
import { planDiscussionBalance } from '../src/modules/targets/infrastructure/postgres/discussion-balance.ts';
import { DeferredReplies } from '../src/modules/matches/infrastructure/postgres/deferred-replies.ts';
import { CommentSamples } from '../src/modules/monitoring/collection-metrics.ts';
import { PostgresSources } from '../src/modules/monitoring/postgres.ts';
import { createMonitoring, SourceModes } from '../src/modules/monitoring/service.ts';

const db = { skip: !process.env.TEST_DATABASE_URL };
const input = new Api.InputChannel({channelId: 552n, accessHash: 7n});
const chatId = utils.getPeerId(new Api.PeerChannel({channelId: input.channelId}));
const chat = { chatId, title: 'Synthetic', username: 'test_chat', kind:'group' };
const old = {accountName:'first',userId:'11'};
const other = {accountName:'second',userId:'12'};
const invalid = () => Object.assign(new Error('private'), {code:400,errorMessage:'CHANNEL_INVALID'});
const lookup = new Api.channels.GetChannels({ id:[input] });

test('channel lookup failures retain only the exact peer, preserving newer access hashes', () => {
  const cache = new Map();
  const client = {entityCache:cache};
  const peer = hash => new Api.InputPeerChannel({channelId:input.channelId,accessHash:hash});
  cache.set(chatId,peer(8n));
  const error = invalid();
  tagPeerFailure(client,lookup,error);
  assert.deepEqual(rpcPeer(error),{chatId,stage:'resolve'});
  assert.equal(cache.get(chatId).accessHash,8n);
  const batch = invalid();
  cache.set(chatId,peer(7n));
  tagPeerFailure(client,new Api.channels.GetChannels({id:[input,input]}),batch);
  assert.equal(rpcPeer(batch),undefined);
  assert.equal(cache.size,1);
  tagPeerFailure(client,lookup,invalid());
  assert.equal(cache.size,0);
  const unrelated = invalid();
  tagPeerFailure(client,new Api.channels.GetParticipant({
    channel:input,participant:new Api.InputPeerUser({userId:78n,accessHash:12n}),
  }),unrelated);
  assert.equal(rpcPeer(unrelated),undefined);
});

test('comment percentiles are scoped to source and identity and omit missing samples', () => {
  const samples = new CommentSamples();
  const now = Date.now();
  for (let n=1;n<=100;n++) samples.observe('one','-22',n*1000,now);
  samples.observe('two','-22',7,now);
  samples.observe('one','-33',5,now);
  assert.equal(samples.read('one','-22').p50Ms,50000);
  assert.equal(samples.read('one','-22').p95Ms,95000);
  assert.equal(samples.read('one').count,101);
  assert.equal(samples.read('two').count,1);
  assert.equal(samples.read('two','-33'),undefined);
});

async function fixture(t) {
  const name='access_'+randomUUID().replaceAll('-','');
  const url=new URL(process.env.TEST_DATABASE_URL);
  const admin=createPool(url.href);
  await admin.query('CREATE SCHEMA '+name);
  url.searchParams.set('options','-c search_path='+name);
  const pool=createPool(url.href);
  t.after(async()=>{
    await pool.end();
    try { await admin.query('DROP SCHEMA '+name+' CASCADE'); } finally { await admin.end(); }
  });
  await migrate(pool);
  await pool.query(`
    INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('first',11),('second',12);
    INSERT INTO telegram_join_targets(account,chat_id,target_kind,target_value,status,created_at)
      VALUES ('first',${chatId},'username','test_chat','joined',now()-interval '3 days');
    INSERT INTO telegram_history_starts(telegram_user_id) VALUES(11),(12);
    INSERT INTO telegram_history_cursors(telegram_user_id,chat_id,topic_id,cursor) VALUES (11,${chatId},0,812),(12,${chatId},0,933);
    INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,attempts,edit_pts,edited,last_reason,retry_at)
      VALUES (11,${chatId},42,2,67,true,'missing',now()+interval '1 day');
    INSERT INTO telegram_reply_diagnostics(telegram_user_id,chat_id,message_id,revision,version)
      SELECT telegram_user_id,chat_id,message_id,revision,35 FROM telegram_deferred_replies`);
  const memberships=createMembershipStore(pool);
  const notifications=[];
  const registry=new AccessRegistry(pool,()=>[old,other],session=>notifications.push(session));
  const source=new PostgresSources(pool);
  const api=createMonitoring(source,new SourceModes(source),{},()=>true,undefined,undefined,registry);
  const list=async(filter='all')=>(await api.list('',0,filter)).unavailableGroups;
  const control=(row,action)=>api.control({...old,chatId,action,revision:row.revision});
  const scan=(members)=>memberships.replace('first','11',members);
  const age=()=>pool.query("UPDATE telegram_unavailable_groups SET missing_since=now()-interval '10 minutes'");
  const rows=async table=>(await pool.query('SELECT to_jsonb(t)::text FROM '+table+' t ORDER BY 1')).rows;
  return {pool,memberships,notifications,list,control,scan,age,rows};
}

test('a failed resolution records the peer and requests a scan without archiving a live group',db,async t=>{
  const {pool,list,scan,rows,notifications,control}=await fixture(t);
  await scan([chat]);
  const before=await rows('telegram_deferred_replies');
  const recorder=createTelegramErrorRecorder(pool);
  const error=invalid();
  tagPeerFailure({},lookup,error);
  await recorder({...old,operation:'rpc',method:'channels.GetChannels',error});
  await recorder({...old,operation:'updates',error});
  const log=createSessionErrorReader(pool,{listNames:async()=>['first'],onlineId:()=>old.userId});
  const {entries}=await log(old);
  assert.equal(entries.length,1);
  assert.equal(entries[0].chatId,chatId);
  assert.equal(entries[0].stage,'resolve');
  assert.equal(entries[0].reason,'CHANNEL_INVALID');
  const [row]=await list('invalid_peer');
  assert.equal(row.title,chat.title);
  assert.equal(row.canReassign,false);
  await assert.rejects(control(row,'reassign'),{code:'INVALID_ARGUMENT'});
  await pool.query('UPDATE telegram_unavailable_groups SET next_check_at=now()');
  await control(row,'access_check');
  assert.deepEqual(notifications,[old]);
  await assert.rejects(control(row,'access_check'),{code:'ABORTED'});
  await scan([chat]);
  assert.equal((await list('recovered'))[0].events.length,2);
  const repeated = invalid();
  tagPeerFailure({},lookup,repeated);
  await recorder({...old,operation:'rpc',method:'channels.GetChannels',error:repeated});
  assert.equal((await list('recovered'))[0].events.length,2);
  assert.deepEqual(await rows('telegram_deferred_replies'),before);
});

test('two complete separated scans archive the original marker; a later return restores it and both positions',db,async t=>{
  const {list,scan,age,rows}=await fixture(t);
  const positions=await rows('telegram_history_cursors');
  const markers=await rows('telegram_deferred_replies');
  const diagnostics=await rows('telegram_reply_diagnostics');
  await scan([]);
  await scan([]);
  assert.equal((await list('membership_missing'))[0].pendingReplies,1);
  assert.deepEqual(await rows('telegram_deferred_replies'),markers);
  await age();
  await scan([]);
  assert.equal((await list('archived'))[0].archivedReplies,1);
  assert.deepEqual(await rows('telegram_deferred_replies'),[]);
  await scan([chat]);
  assert.deepEqual(await rows('telegram_deferred_replies'),markers);
  assert.deepEqual(await rows('telegram_reply_diagnostics'),diagnostics);
  assert.deepEqual(await rows('telegram_history_cursors'),positions);
  assert.equal((await list('recovered'))[0].archivedReplies,0);
});

test('a later edit wins and the old marker cannot reappear on a second return',db,async t=>{
  const {pool,scan,age,rows}=await fixture(t);
  await scan([]); await age(); await scan([]);
  const [source]=await new PostgresSources(pool).list('',0);
  assert.equal(source.accessStatus,'archived');
  await pool.query(`INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,edited,edit_pts)
    VALUES(11,${chatId},42,true,987)`);
  await scan([chat]);
  assert.equal((await pool.query('SELECT edit_pts FROM telegram_deferred_replies')).rows[0].edit_pts,987);
  assert.deepEqual(await rows('telegram_reply_diagnostics'),[]);
  await pool.query('DELETE FROM telegram_deferred_replies');
  await scan([]); await age(); await scan([]); await scan([chat]);
  assert.deepEqual(await rows('telegram_deferred_replies'),[]);
  assert.equal((await pool.query('SELECT (item).edit_pts FROM telegram_suspended_replies WHERE superseded_at IS NOT NULL')).rows[0].edit_pts,67);
});

test('an explicit restriction blocks transfer even to an existing member',db,async t=>{
  const {pool,memberships,list,scan,age}=await fixture(t);
  const error=Object.assign(invalid(),{errorMessage:'USER_BANNED_IN_CHANNEL'});
  tagPeerFailure({},lookup,error);
  await createTelegramErrorRecorder(pool)({...old,operation:'rpc',method:'channels.GetChannels',error});
  await scan([]); await age(); await scan([]);
  await memberships.replace('second','12',[chat]);
  assert.deepEqual(await list('replacement'),[]);
  assert.equal((await list('restricted'))[0].canReassign,false);
});

test('transfer validates live candidate and revision; original positions stay bound to their Telegram accounts',db,async t=>{
  const {pool,memberships,list,control,scan,age,rows}=await fixture(t);
  const positions=await rows('telegram_history_cursors');
  await scan([]); await age(); await scan([]);
  await memberships.replace('second','12',[chat]);
  const [row]=await list('replacement');
  assert.equal(row.replacementAccount,'second');
  assert.equal(row.canReassign,true);
  await memberships.replace('second','12',[]);
  await assert.rejects(control(row,'reassign'),{code:'ABORTED'});
  await memberships.replace('second','12',[chat]);
  await control(row,'reassign');
  await assert.rejects(control(row,'reassign'),{code:'ABORTED'});
  assert.equal((await pool.query('SELECT account FROM telegram_join_targets')).rows[0].account,'second');
  assert.equal((await list('archived'))[0].reason,'reassigned');
  assert.deepEqual(await rows('telegram_history_cursors'),positions);
});

test('040 suggests the least loaded eligible participant and rechecks before explicit transfer',db,async t=>{
  const {pool,memberships,scan,age,rows}=await fixture(t);
  const third={accountName:'third',userId:'13'};
  await pool.query("INSERT INTO telegram_accounts(account,telegram_user_id) VALUES ('third',13)");
  await scan([]); await age(); await scan([]);
  await memberships.replace('second','12',[chat]);
  await memberships.replace('third','13',[chat]);
  const loads = {first:90,second:80,third:10};
  const registry=new AccessRegistry(pool,()=>[old,other,third],()=>{},s=>loads[s.accountName]);
  const list=async()=> (await registry.list('replacement','',0)).unavailableGroups;
  const before=await rows('telegram_join_targets');
  const [proposal]=await list();
  assert.equal(proposal.replacementAccount,'third');
  loads.third=null;
  await assert.rejects(registry.control({...old,chatId,action:'reassign',revision:proposal.revision}),{code:'ABORTED'});
  assert.equal((await list())[0].replacementAccount,'second');
  await pool.query("INSERT INTO telegram_unread_waits VALUES (12,now()+interval '1 minute')");
  assert.deepEqual(await list(),[]);
  assert.deepEqual(await rows('telegram_join_targets'),before);
});

test('040 read-only review requires two active memberships, matching discussions and fresh destination evidence',db,async t=>{
  const {pool,memberships,rows}=await fixture(t);
  for (const session of [old,other]) {
    await memberships.replace(session.accountName,session.userId,[{...chat,kind:'channel'}]);
  }
  await pool.query("UPDATE telegram_memberships SET monitoring_started_at=now()-interval '1 hour' WHERE account='first'");
  await pool.query(`INSERT INTO telegram_discussion_hints
    (telegram_user_id,channel_id,group_id,position_id,checked_at,next_at,requests,comments,roots,activity,duration_ms)
    VALUES (11,$1,-555,1,now()-interval '20 min',now(),3,1,'[]','[]',18000),
           (12,$1,-555,1,now()-interval '1 min',now(),1,0,'[]','[]',3000)`,[chatId]);
  const before=await rows('telegram_join_targets');
  // A successful check from an earlier membership cannot confirm the new one.
  assert.deepEqual(await planDiscussionBalance(pool),[]);
  await pool.query("UPDATE telegram_memberships SET monitoring_started_at=now()-interval '1 hour' WHERE account='second'");
  const [candidate]=await planDiscussionBalance(pool);
  assert.equal(candidate.owner,'first');
  assert.equal(candidate.candidate,'second');
  assert.equal(candidate.ownerSweepSeconds,18);
  assert.equal(candidate.candidateSweepSeconds,3);
  assert.deepEqual(await rows('telegram_join_targets'),before);
  await pool.query('UPDATE telegram_discussion_hints SET group_id=-556 WHERE telegram_user_id=12');
  assert.deepEqual(await planDiscussionBalance(pool),[]);
  await pool.query('UPDATE telegram_discussion_hints SET group_id=-555 WHERE telegram_user_id=12');
  await pool.query("INSERT INTO telegram_source_modes(account,telegram_user_id,chat_id,mode) VALUES ('second',12,$1,'messages')",[chatId]);
  assert.deepEqual(await planDiscussionBalance(pool),[]);
  await pool.query("UPDATE telegram_source_modes SET mode='all'");
  await pool.query("UPDATE telegram_membership_snapshots SET synced_at=now()-interval '2 min' WHERE account='second'");
  assert.deepEqual(await planDiscussionBalance(pool),[]);
});

test('a pending approval takes precedence over the old access observation',db,async t=>{
  const {pool,list,scan,control}=await fixture(t);
  await scan([]);
  const [previous]=await list();
  await pool.query("UPDATE telegram_join_targets SET status='awaiting_approval',approval_requested_at=now()");
  const rows=await list();
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,'awaiting_approval');
  assert.equal(rows[0].canReassign,false);
  assert.equal(rows[0].canCheck,false);
  await assert.rejects(control(previous,'access_check'),{code:'ABORTED'});
});

test('verified cleanup appears in the registry and preserves the existing departure archive',db,async t=>{
  const {pool,rows,list,scan}=await fixture(t);
  await scan([chat]);
  const markers=await rows('telegram_deferred_replies');
  const lease=await createCleanupStore(pool).begin('first','11',randomUUID(),[{peerId:chatId,kind:'supergroup'}]);
  try {
    await lease.record(chatId,'left');
    await lease.finish({live:[]});
  } finally {
    await lease.release();
  }
  const [item]=await list('archived');
  assert.equal(item.reason,'departed');
  assert.equal(item.pendingReplies,0);
  assert.equal(item.archivedReplies,1);
  assert.deepEqual(await rows('telegram_deferred_replies'),markers);
  await scan([]);
  await scan([chat]);
  assert.equal((await list('recovered'))[0].pendingReplies,1);
});

test('a restored login follows the original Telegram identity even under a new session name',db,async t=>{
  const {pool,memberships,scan,age,rows,list}=await fixture(t);
  const before=await rows('telegram_deferred_replies');
  await scan([]); await age(); await scan([]);
  await pool.query(`DELETE FROM telegram_join_targets;
    DELETE FROM telegram_membership_snapshots;
    DELETE FROM telegram_accounts WHERE account='first';
    INSERT INTO telegram_accounts(account,telegram_user_id) VALUES('first',13),('restored',11)`);
  await memberships.replace('first','13',[chat]);
  assert.deepEqual(await rows('telegram_deferred_replies'),[]);
  await memberships.replace('restored','11',[chat]);
  assert.deepEqual(await rows('telegram_deferred_replies'),before);
  assert.equal((await list('recovered'))[0].accountName,'restored');
});

test('a renewed membership observation between misses starts a new confirmation period',db,async t=>{
  const {pool,list,scan,age,rows}=await fixture(t);
  await scan([]); await age();
  const before=await rows('telegram_deferred_replies');
  await pool.query("UPDATE telegram_join_targets SET membership_observed_at=now()-interval '2 minutes'");
  await scan([]);
  assert.deepEqual(await rows('telegram_deferred_replies'),before);
  assert.equal((await list('membership_missing')).length,1);
  await pool.query("UPDATE telegram_unavailable_groups SET missing_since=now()-interval '6 minutes'");
  await pool.query("UPDATE telegram_join_targets SET membership_observed_at=now()-interval '8 minutes'");
  await scan([]);
  assert.equal((await list('archived')).length,1);
});

test('a delayed replay cannot displace a newer saved edit on either side of an archive scan',db,async t=>{
  const {pool,list,scan,age,rows}=await fixture(t);
  const before=await rows('telegram_deferred_replies');
  const diagnostics=await rows('telegram_reply_diagnostics');
  const replay=()=>pool.query(`INSERT INTO telegram_deferred_replies(telegram_user_id,chat_id,message_id,edited,edit_pts)
    VALUES(11,${chatId},42,true,31)`);
  await scan([]); await age(); await scan([]);
  await replay(); await scan([]);
  assert.equal((await list('archived'))[0].archivedReplies,1);
  await replay(); await scan([chat]);
  assert.deepEqual(await rows('telegram_deferred_replies'),before);
  assert.deepEqual(await rows('telegram_reply_diagnostics'),diagnostics);
  assert.equal((await list('recovered'))[0].archivedReplies,0);
});

test('an RPC failure after the first missing snapshot does not hide a confirmed replacement',db,async t=>{
  const {pool,scan,age,memberships,list}=await fixture(t);
  await scan([]); await age();
  const error=invalid();
  tagPeerFailure({},lookup,error);
  await createTelegramErrorRecorder(pool)({...old,operation:'rpc',method:'channels.GetChannels',error});
  await scan([]);
  await memberships.replace('second','12',[chat]);
  const [row]=await list('replacement');
  assert.equal(row?.replacementAccount,'second');
  assert.equal(row.lastError,'CHANNEL_INVALID');
});

test('a diagnostic lease is revoked when access is lost, even after the group returns',db,async t=>{
  const {pool,scan,age,rows}=await fixture(t);
  await pool.query(`UPDATE telegram_deferred_replies SET attempts=8,retry_at=NULL,safety_reviewed=true;
    UPDATE telegram_reply_diagnostics SET leased=true,available_at=now()+interval '5 minutes'`);
  const pending=await rows('telegram_deferred_replies');
  const {revision}=JSON.parse(pending[0].to_jsonb);
  await scan([]); await age(); await scan([]); await scan([chat]);
  await new DeferredReplies(pool).settle('11',{chatId,messageId:42,revision:String(revision),diagnostic:true},true);
  assert.deepEqual(await rows('telegram_deferred_replies'),pending);
  const renewed=await pool.query('SELECT leased,available_at>now() AS waiting FROM telegram_reply_diagnostics');
  assert.deepEqual(renewed.rows,[{leased:false,waiting:true}]);
});

test('monitoring uses the same bounded samples on search and first page without leaking internal windows',db,async t=>{
  const {pool,scan}=await fixture(t);
  await scan([chat]);
  await pool.query(`INSERT INTO captured_messages(account,chat_id,message_id,body,sent_at,message_details)
    SELECT 'first',-42,n,'sample',now()-n*interval '1 second',
      jsonb_build_object('sessionUserId',CASE WHEN n=3 THEN '99' ELSE '11' END,
        'discussion',jsonb_build_object('channelId',CASE WHEN n=2 THEN '-44' ELSE '${chatId}' END))
    FROM generate_series(1,3) n`);
  const source=new PostgresSources(pool);
  const api=createMonitoring(source,new SourceModes(source),{healthFor:()=>undefined},()=>true);
  const first=await api.list('',0);
  assert.equal(first.performance.comments.count,3);
  assert.equal('samples' in first.performance,false);
  const filtered=await api.list('Synthetic',0);
  assert.equal(filtered.performance,undefined);
  assert.equal(filtered.sources[0].commentLatency.count,1);
  assert.equal(filtered.sources[0].sessionCommentLatency.count,2);
  assert.equal(filtered.sources[0].sessionCommentLatency.p95Ms,2000);
});
