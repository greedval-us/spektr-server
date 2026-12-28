import { archiveReplies, restoreReplies } from './suspended-replies.ts';
import type { Pool, PoolClient } from 'pg';
import { lockMembershipPublication } from './membership-lock.ts';
import { transaction } from './pool.js';
import { missingMembership } from './reply-access.ts';

const observations = new Map([
  ['CHANNEL_INVALID','invalid_peer'], ['CHANNEL_PRIVATE','access_lost'],
  ['USER_NOT_PARTICIPANT','access_lost'], ['CHAT_FORBIDDEN','access_lost'],
  ['CHANNEL_PUBLIC_GROUP_NA','access_lost'], ['USER_BANNED_IN_CHANNEL','restricted'],
]);

export async function recordAccessFailure(pool: Pool, account: string, userId: string, chatId: string, reason: string) {
  const status = observations.get(reason);
  if (!status) return false;
  return transaction(pool, async db => {
    await lockMembershipPublication(db,account);
    const { rowCount } = await db.query(`
      INSERT INTO telegram_unavailable_groups AS g
        (account,telegram_user_id,chat_id,status,reason,last_error,title,username,next_check_at)
      SELECT a.account,a.telegram_user_id,$3,$4,$5,$5,coalesce(m.title,''),coalesce(m.username,''),now()+interval '5 minutes'
      FROM telegram_accounts a LEFT JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
      LEFT JOIN telegram_memberships m ON m.account=s.account AND m.chat_id=$3
      WHERE a.account=$1 AND a.telegram_user_id=$2
      ON CONFLICT (telegram_user_id,chat_id) DO UPDATE SET
        account=excluded.account,
        status=CASE WHEN excluded.status='restricted' THEN excluded.status
          WHEN g.status IN ('archived','restricted') OR g.missing_since IS NOT NULL THEN g.status
          ELSE excluded.status END,
        reason=CASE WHEN excluded.status='restricted' THEN excluded.reason
          WHEN g.status IN ('archived','restricted') OR g.missing_since IS NOT NULL THEN g.reason
          ELSE excluded.reason END,
        last_error=excluded.last_error,
        failure_count=g.failure_count+1,last_checked_at=clock_timestamp(),revision=DEFAULT,
        next_check_at=excluded.next_check_at,recovered_at=NULL,
        replacement_account=CASE WHEN g.status='recovered' THEN NULL ELSE g.replacement_account END,
        first_failed_at=CASE WHEN g.status='recovered' THEN clock_timestamp() ELSE g.first_failed_at END
      WHERE g.account<>excluded.account OR g.last_error<>excluded.last_error
        OR g.next_check_at<=now() OR g.next_check_at IS NULL`,
    [account,userId,chatId,status,reason]);
    return !!rowCount;
  });
}

// A complete scan confirms only this identity's access. Never infer global deletion.
export async function reconcileGroupAccess(db: PoolClient, account: string, userId: string) {
  const params = [account,userId];
  const observed = await db.query(`
    WITH changes AS (
    INSERT INTO telegram_unavailable_groups AS g
      (account,telegram_user_id,chat_id,title,username,status,reason,missing_since,last_checked_at)
    SELECT DISTINCT ON (t.chat_id) a.account,a.telegram_user_id,t.chat_id,coalesce(t.title,''),
      CASE WHEN t.target_kind='username' THEN t.target_value ELSE '' END,
      'membership_missing','membership_missing',s.scan_started_at,s.synced_at
    FROM telegram_accounts a JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
    JOIN telegram_join_targets t USING(account)
    WHERE a.account=$1 AND a.telegram_user_id=$2 AND ${missingMembership}
    ORDER BY t.chat_id,t.id
    ON CONFLICT (telegram_user_id,chat_id) DO UPDATE SET
      account=excluded.account,missing_since=excluded.missing_since, last_checked_at=excluded.last_checked_at,
      first_failed_at=CASE WHEN g.status='recovered' THEN clock_timestamp() ELSE g.first_failed_at END,
      failure_count=g.failure_count+1,revision=DEFAULT,recovered_at=NULL,replacement_account=NULL,
      status=CASE WHEN g.status='restricted' THEN g.status ELSE excluded.status END,
      reason=CASE WHEN g.status='restricted' THEN g.reason ELSE excluded.reason END
    WHERE g.archived_at IS NULL AND (g.missing_since IS NULL OR g.account<>excluded.account
      OR EXISTS (SELECT FROM telegram_join_targets newer WHERE newer.account=excluded.account
        AND newer.chat_id=excluded.chat_id AND newer.status IN ('joined','already_member')
        AND coalesce(newer.membership_observed_at,newer.created_at)>=g.missing_since))
      AND g.last_checked_at<excluded.missing_since
    RETURNING 1
    )
    SELECT 1 WHERE EXISTS (SELECT FROM changes) OR EXISTS (
      SELECT FROM telegram_unavailable_groups WHERE telegram_user_id=$2 AND status<>'recovered'
    )`, params);
  if (!observed.rowCount) return;

  // Serialize the marker, its diagnostic reservation and the archive in one transaction.
  // Two separate scans, at least five minutes apart, must still agree on the missing peer.
  await db.query(`
    WITH verified AS (
      UPDATE telegram_unavailable_groups g SET archived_at=clock_timestamp(),
        status=CASE WHEN g.status='restricted' THEN g.status ELSE 'archived' END,
        last_checked_at=s.synced_at,failure_count=g.failure_count+1,revision=DEFAULT
      FROM telegram_accounts a JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
      WHERE a.account=$1 AND a.telegram_user_id=$2 AND g.account=$1 AND g.telegram_user_id=$2
        AND g.archived_at IS NULL AND s.scan_started_at>=g.missing_since+interval '5 minutes'
        AND s.scan_started_at>g.last_checked_at
        AND EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=$1 AND t.chat_id=g.chat_id AND ${missingMembership})
        AND NOT EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=$1 AND t.chat_id=g.chat_id
          AND (t.status IN ('joining','awaiting_approval','assigned')
            OR (t.status IN ('joined','already_member') AND coalesce(t.membership_observed_at,t.created_at)>=g.missing_since)))
      RETURNING g.telegram_user_id,g.chat_id,g.archived_at
    )
    INSERT INTO telegram_reply_archives SELECT * FROM verified
    ON CONFLICT (telegram_user_id,chat_id) DO UPDATE SET archived_at=greatest(telegram_reply_archives.archived_at,excluded.archived_at)`, params);
  await archiveReplies(db,account,userId);

  const returned = await db.query<{ chat_id: string }>(`
    UPDATE telegram_unavailable_groups g SET account=s.account,status='recovered', reason='membership_restored',
      title=m.title,username=coalesce(m.username,''),recovered_at=clock_timestamp(),archived_at=NULL,
      last_checked_at=s.synced_at,revision=DEFAULT,missing_since=NULL
    FROM telegram_memberships m JOIN telegram_membership_snapshots s USING(account)
    JOIN telegram_accounts a USING(account,telegram_user_id)
    WHERE s.account=$1 AND g.telegram_user_id=$2 AND s.telegram_user_id=g.telegram_user_id
      AND m.chat_id=g.chat_id AND g.status<>'recovered' AND s.scan_started_at>g.last_checked_at
      AND NOT EXISTS (SELECT FROM telegram_reply_archives x WHERE x.telegram_user_id=$2 AND x.chat_id=g.chat_id)
    RETURNING g.chat_id::text`,params);
  if (returned.rowCount) await restoreReplies(db,userId,returned.rows.map(row=>row.chat_id));
}
