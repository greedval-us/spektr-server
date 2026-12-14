import { lockKeys } from '../../../../db/lock-keys.js';
import { noteInspectionLimit } from './coverage-checks.ts';
import { lockMembershipPublication } from '../../../../db/membership-lock.ts';
import { withSessionLocks, type LockedConnection, type SqlConnection } from '../../../../db/session-locks.ts';
import type { Pool } from 'pg';
import type { Session } from '../../domain/target.ts';
import type { SharedChat, SharedChatStore } from '../../ports/maintenance.ts';
import { transactionOnClient } from '../../../../db/transaction-on-client.ts';

type Resolve = (job: SharedChat, store: SharedChatStore, signal: AbortSignal) => Promise<void>;
type Overlap = { chat_id: string; accounts: string[] };

async function findOverlap(db: SqlConnection, online: Session[], allowed: string[], chatId: string | null = null) {
  const result = await db.query<Overlap>(`
    WITH members AS (
      SELECT m.chat_id,m.account,m.conflict_retry_at,
        EXISTS (SELECT 1 FROM telegram_join_targets t WHERE t.chat_id=m.chat_id AND t.account=m.account
          AND t.status='joined') AS assigned,
        EXISTS (SELECT 1 FROM telegram_join_targets t WHERE t.chat_id=m.chat_id AND t.account=m.account
          AND t.status='already_member') AS covered
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      JOIN telegram_accounts a ON a.account=s.account AND a.telegram_user_id=s.telegram_user_id
      JOIN unnest($1::text[], $2::bigint[]) live(name,uid) ON live.name=a.account AND live.uid=a.telegram_user_id
      WHERE m.chat_id=ANY($4::bigint[]) AND ($3::bigint IS NULL OR m.chat_id=$3) AND (a.join_blocked_until IS NULL OR a.join_blocked_until<=now())
        AND NOT EXISTS (SELECT 1 FROM telegram_target_removals r WHERE r.chat_id=m.chat_id AND r.status<>'removed')
        AND NOT EXISTS (SELECT 1 FROM telegram_join_targets t WHERE t.chat_id=m.chat_id AND t.account=m.account
          AND t.status='awaiting_approval')
        AND NOT EXISTS (SELECT 1 FROM telegram_cleanup_runs c WHERE c.account=m.account AND c.status IN ('queued','running'))
    )
    SELECT chat_id,array_agg(account ORDER BY assigned DESC, covered DESC, account COLLATE "C") AS accounts
    FROM members GROUP BY chat_id HAVING count(*)>1 AND coalesce(max(conflict_retry_at)<=now(),true)
    ORDER BY chat_id LIMIT 1`, [online.map(s => s.accountName), online.map(s => s.userId), chatId, allowed]);
  return result.rows[0];
}

async function transfer(db: SqlConnection, chatId: string, from: string, to: string) {
  // Preserve public and private aliases even if the server stops after Telegram accepts the exit.
  await db.query(`UPDATE telegram_join_targets SET account=$3, membership_observed_at=clock_timestamp(),
    status=CASE WHEN status='joined' THEN 'joined' ELSE 'already_member' END,
    approval_alias=false, approval_requested_at=NULL, recheck_membership=false, join_failures=0, failure_reason=NULL
    WHERE chat_id=$1 AND account=$2 AND status IN ('joined','already_member','awaiting_approval','joining','assigned')`,
  [chatId,from,to]);
}

async function forgetMember(db: LockedConnection, chatId: string, name: string, userId: string) {
  return transactionOnClient(db, async () => {
    await lockMembershipPublication(db, name);
    await db.query(`WITH changed AS (UPDATE telegram_membership_snapshots SET last_conflict_exit_at=clock_timestamp()
      WHERE account=$1 AND telegram_user_id=$2 RETURNING account)
      DELETE FROM telegram_memberships m USING changed WHERE m.account=changed.account AND m.chat_id=$3`,
    [name,userId,chatId]);
  });
}

function sharedChatStore(db: LockedConnection, chatId: string): SharedChatStore {
  return {
    transfer: (from, to) => transfer(db, chatId, from.accountName, to.accountName),
    forget: member => forgetMember(db, chatId, member.accountName, member.userId),
    noteLimit: (member, error) => noteInspectionLimit(db, member, error),
  };
}

export async function withNextSharedChat(pool: Pool, online: Session[], allowed: string[], retryMs: number, run: Resolve) {
  if (!allowed.length) return false;
  const candidate = await findOverlap(pool, online, allowed);
  if (!candidate) return false;
  return withSessionLocks(pool, async (db, lock) => {
    const chatId = candidate.chat_id;
    const names = candidate.accounts.slice(0, 2);
    await lock(lockKeys.sharedChat(chatId));
    await lock(lockKeys.privateJoin, true);
    for (const name of names) await lock(lockKeys.account(name));
    const next = await findOverlap(db, online, allowed, chatId);
    if (!next || names.some((name, i) => next.accounts[i] !== name)) return false;
    // Persist the retry window before any network call, including across restart.
    await db.query(`UPDATE telegram_memberships SET conflict_retry_at=now()+$2*interval '1 millisecond'
      WHERE chat_id=$1`, [chatId, retryMs]);
    const [keeper, extra] = names.map(name => online.find(member => member.accountName === name));
    if (!keeper || !extra) return false;
    await run({ chatId, pair: [keeper, extra] }, sharedChatStore(db, chatId), db.signal);
    return true;
  });
}
