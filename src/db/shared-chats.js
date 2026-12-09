import { telegramConfig } from '../config/telegram.js';
import { noteInspectionLimit } from './coverage-checks.js';
import { lockMembershipPublication } from './memberships.js';
import { withSessionLocks } from './session-locks.js';

async function findOverlap(db, online, chatId = null) {
  const result = await db.query(`
    WITH members AS (
      SELECT m.chat_id,m.account,m.conflict_retry_at,
        EXISTS (SELECT 1 FROM telegram_join_targets t WHERE t.chat_id=m.chat_id AND t.account=m.account
          AND t.status='joined') AS assigned,
        EXISTS (SELECT 1 FROM telegram_join_targets t WHERE t.chat_id=m.chat_id AND t.account=m.account
          AND t.status='already_member') AS covered
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      JOIN telegram_accounts a ON a.account=s.account AND a.telegram_user_id=s.telegram_user_id
      JOIN unnest($1::text[], $2::bigint[]) live(name,uid) ON live.name=a.account AND live.uid=a.telegram_user_id
      WHERE ($3::bigint IS NULL OR m.chat_id=$3) AND (a.join_blocked_until IS NULL OR a.join_blocked_until<=now())
        AND NOT EXISTS (SELECT 1 FROM telegram_target_removals r WHERE r.chat_id=m.chat_id AND r.status<>'removed')
        AND NOT EXISTS (SELECT 1 FROM telegram_join_targets t WHERE t.chat_id=m.chat_id AND t.account=m.account
          AND t.status='awaiting_approval')
        AND NOT EXISTS (SELECT 1 FROM telegram_cleanup_runs c WHERE c.account=m.account AND c.status IN ('queued','running'))
    )
    SELECT chat_id,array_agg(account ORDER BY assigned DESC, covered DESC, account COLLATE "C") AS accounts
    FROM members GROUP BY chat_id HAVING count(*)>1 AND coalesce(max(conflict_retry_at)<=now(),true)
    ORDER BY chat_id LIMIT 1`, [online.map(s => s.accountName), online.map(s => s.userId), chatId]);
  return result.rows[0];
}

async function transfer(db, chatId, from, to) {
  // Preserve public and private aliases even if the server stops after Telegram accepts the exit.
  await db.query(`UPDATE telegram_join_targets SET account=$3, membership_observed_at=clock_timestamp(),
    status=CASE WHEN status='joined' THEN 'joined' ELSE 'already_member' END,
    approval_alias=false, approval_requested_at=NULL, recheck_membership=false, join_failures=0, failure_reason=NULL
    WHERE chat_id=$1 AND account=$2 AND status IN ('joined','already_member','awaiting_approval','joining','assigned')`,
  [chatId,from,to]);
}

async function forgetMember(db, chatId, name, userId) {
  await db.query('BEGIN');
  try {
    await lockMembershipPublication(db, name);
    await db.query(`WITH changed AS (UPDATE telegram_membership_snapshots SET last_conflict_exit_at=clock_timestamp()
      WHERE account=$1 AND telegram_user_id=$2 RETURNING account)
      DELETE FROM telegram_memberships m USING changed WHERE m.account=changed.account AND m.chat_id=$3`,
    [name,userId,chatId]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function resolvePair(db, monitor, online, chatId, pair) {
  const identities = new Map(online.map(s => [s.accountName,s.userId]));
  function account(name) {
    const current = monitor.targetAccount(name);
    if (current.userId !== identities.get(name)) throw Object.assign(new Error('Session changed'), { code: 'ABORTED' });
    return current;
  }
  async function telegram(name, action) {
    try { return await action(account(name)); }
    catch (error) {
      if (error.code === 'RESOURCE_EXHAUSTED' && error.retryable !== false) {
        await noteInspectionLimit(db, { accountName: name, userId: identities.get(name) }, error);
      }
      throw error;
    }
  }
  const hasChat = name => telegram(name, async session => (await session.listMemberships()).some(m => m.chatId === chatId));
  async function leave(keeper, extra) {
    let verificationError;
    const result = await telegram(extra, session => session.leaveGroup(chatId, async () => {
      try {
        const present = await hasChat(keeper);
        account(keeper);
        account(extra);
        if (!present) {
          // The outgoing session was just seen in its own Telegram dialogs.
          await transfer(db, chatId, keeper, extra);
          await forgetMember(db, chatId, keeper, identities.get(keeper));
          return false;
        }
        await transfer(db, chatId, extra, keeper);
        return true;
      } catch (error) {
        // A failure on the keeper must not impose a Telegram wait on the outgoing account.
        verificationError = error;
        return false;
      }
    }));
    if (verificationError) throw verificationError;
    return result;
  }

  let [keeper, extra] = pair;
  let result = await leave(keeper, extra);
  if (result === 'owner') {
    [keeper, extra] = [extra, keeper];
    result = await leave(keeper, extra);
  }
  if (result === 'absent' && await hasChat(keeper)) await transfer(db, chatId, extra, keeper);
  if (result === 'left' || result === 'absent') await forgetMember(db, chatId, extra, identities.get(extra));
}

export async function reconcileSharedChat(pool, monitor, online) {
  const candidate = await findOverlap(pool, online);
  if (!candidate) return false;
  try {
    return await withSessionLocks(pool, async (db, lock) => {
      const chatId = candidate.chat_id;
      const pair = candidate.accounts.slice(0, 2);
      await lock(':spektr-shared-chat:' + chatId);
      await lock(':spektr-private-join', true);
      for (const name of pair) await lock(':spektr-account:' + name);
      const next = await findOverlap(db, online, chatId);
      if (!next || pair.some((name,i) => next.accounts[i] !== name)) return false;
      // Persist the retry window before any network call, including across restart.
      await db.query(`UPDATE telegram_memberships SET conflict_retry_at=now()+$2*interval '1 millisecond'
        WHERE chat_id=$1`, [chatId,telegramConfig.membershipFreshnessMs]);
      await resolvePair(db, monitor, online, chatId, pair);
      return true;
    });
  } catch (error) {
    if (error.code === 'ABORTED') return false;
    throw error;
  }
}
