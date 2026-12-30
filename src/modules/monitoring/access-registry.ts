import type { Pool, PoolClient } from 'pg';
import { failure } from '../../errors.js';
import { telegramConfig } from '../../config/telegram.js';
import { isPositiveId } from '../../validation.js';
import { lockSql } from '../../db/lock-keys.js';
import { lockMembershipPublication } from '../../db/membership-lock.ts';
import { transaction } from '../../db/pool.js';
import { clearance } from '../../db/join-clearance.js';
import { unconfirmedApproval } from '../../db/reply-access.ts';
import type { AccessEntry, Command, GroupAccess, Identity } from './ports.ts';
import { sourcePageSize } from './ports.ts';

type Session = Pick<Identity,'accountName'|'userId'>;
type AccessRow = Omit<AccessEntry,'firstFailedAt'|'lastCheckedAt'|'nextCheckAt'> & {
  firstFailedAt: Date; lastCheckedAt: Date | null; nextCheckAt: Date | null;
};

const filters = new Set(['all','membership_missing','access_lost','awaiting_approval','replacement',
  'restricted','archived','recovered','invalid_peer']);

// Require fresh evidence for the exact peer and login, never an alias or a preview.
// An existing participant can take ownership without a Telegram join or a cursor transplant.
const candidate = `
  SELECT a.account,a.telegram_user_id,s.synced_at
  FROM telegram_accounts a JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
  JOIN telegram_memberships m USING(account)
  JOIN online o USING(account,telegram_user_id)
  WHERE m.chat_id=g.chat_id AND a.telegram_user_id<>g.telegram_user_id
    AND o.reader_load IS NOT NULL
    AND g.status='archived' AND g.reason='membership_missing' AND g.replacement_account IS NULL
    AND s.synced_at>now()-${telegramConfig.membershipFreshnessMs}*interval '1 millisecond'
    AND ${clearance}
    AND NOT EXISTS (SELECT FROM telegram_unread_waits w WHERE w.telegram_user_id=a.telegram_user_id AND w.blocked_until>now())
    AND NOT EXISTS (SELECT FROM telegram_account_restrictions r WHERE r.telegram_user_id=a.telegram_user_id)
    AND NOT EXISTS (SELECT FROM telegram_unavailable_groups x WHERE x.telegram_user_id=a.telegram_user_id
      AND x.chat_id=g.chat_id AND x.status<>'recovered')
    AND NOT EXISTS (SELECT FROM telegram_source_modes z WHERE z.telegram_user_id=a.telegram_user_id AND z.chat_id=g.chat_id AND z.mode='off')
    AND NOT EXISTS (SELECT FROM chat_capture_settings z WHERE z.telegram_user_id=a.telegram_user_id AND z.chat_id=g.chat_id AND z.paused)
    AND NOT EXISTS (SELECT FROM telegram_memberships z WHERE z.account=g.account AND z.chat_id=g.chat_id)
    AND EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=g.account AND t.chat_id=g.chat_id
      AND t.status IN ('joined','already_member') AND coalesce(t.membership_observed_at,t.created_at)<g.missing_since)
    AND NOT EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=g.account AND t.chat_id=g.chat_id
      AND t.status IN ('joined','already_member') AND coalesce(t.membership_observed_at,t.created_at)>=g.missing_since)
    AND NOT EXISTS (SELECT FROM telegram_target_removals z WHERE z.chat_id=g.chat_id AND z.status<>'removed')
    AND NOT EXISTS (SELECT FROM telegram_join_targets t WHERE t.chat_id=g.chat_id AND t.status IN ('joining','awaiting_approval','assigned'))
  ORDER BY o.reader_load, a.account COLLATE "C" LIMIT 1`;
const online = `online AS (SELECT * FROM unnest($1::text[],$2::bigint[],$3::int[]) AS o(account,telegram_user_id,reader_load))`;

const listing = `WITH ${online}, pending AS (
  SELECT DISTINCT ON (t.account,t.chat_id) t.account,a.telegram_user_id,t.chat_id,t.title,t.target_kind,
    t.target_value,t.approval_requested_at,t.created_at,t.next_join_at,t.id
  FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
  WHERE t.chat_id IS NOT NULL AND ${unconfirmedApproval}
  ORDER BY t.account,t.chat_id,t.id DESC
), observed AS (
  SELECT g.account,g.telegram_user_id,g.chat_id,g.title,g.username,g.status,g.reason,g.last_error,g.failure_count,
    g.first_failed_at,g.last_checked_at,g.next_check_at,g.revision,g.replacement_account,g.missing_since
  FROM telegram_unavailable_groups g JOIN telegram_accounts a USING(account,telegram_user_id)
  WHERE NOT EXISTS (SELECT FROM pending t WHERE t.telegram_user_id=g.telegram_user_id AND t.chat_id=g.chat_id)
  UNION ALL
  SELECT t.account,t.telegram_user_id,t.chat_id,coalesce(t.title,''),
    CASE WHEN t.target_kind='username' THEN t.target_value ELSE '' END,
    'awaiting_approval','awaiting_approval','',0,coalesce(t.approval_requested_at,t.created_at),NULL,t.next_join_at,t.id,NULL,NULL
  FROM pending t
), entries AS (
  SELECT g.*, c.account AS replacement, c.telegram_user_id AS candidate_id,
    CASE WHEN c.account IS NOT NULL THEN 'replacement' ELSE g.status END AS state
  FROM observed g LEFT JOIN LATERAL (${candidate}) c ON true
  WHERE $4='' OR strpos(lower(concat_ws(' ',g.account,g.title,g.username,g.chat_id)),lower($4))>0
), matched AS (
  SELECT * FROM entries WHERE $5='all' OR state=$5
), page AS (
  SELECT * FROM matched ORDER BY first_failed_at DESC,account,chat_id LIMIT $6 OFFSET $7
)
SELECT (SELECT count(*)::int FROM matched) AS total, p.account AS "accountName",p.telegram_user_id::text AS "userId",
  p.chat_id::text AS "chatId",p.title,p.username,p.state AS status,p.reason,p.last_error AS "lastError",
  p.first_failed_at AS "firstFailedAt",p.last_checked_at AS "lastCheckedAt",p.next_check_at AS "nextCheckAt",
  p.failure_count AS "failureCount",coalesce(p.replacement,p.replacement_account,'') AS "replacementAccount",
  coalesce(h.cursor::text,'') AS "historyCursor", p.revision||':'||coalesce(p.candidate_id,0) AS revision,
  p.candidate_id IS NOT NULL AS "canReassign", p.status NOT IN ('recovered','awaiting_approval')
    AND (p.next_check_at IS NULL OR p.next_check_at<=now()) AND o.account IS NOT NULL AS "canCheck",
  (SELECT count(DISTINCT r.message_id)::int FROM telegram_suspended_replies r
    WHERE r.telegram_user_id=p.telegram_user_id AND r.chat_id=p.chat_id AND r.superseded_at IS NULL)
    + CASE WHEN x.chat_id IS NOT NULL THEN q.markers ELSE 0 END AS "archivedReplies",
  CASE WHEN x.chat_id IS NULL THEN q.markers ELSE 0 END AS "pendingReplies",
  coalesce((SELECT json_agg(recent) FROM (
    SELECT e.occurred_at AS "occurredAt",e.status,e.reason FROM telegram_access_events e
    WHERE e.telegram_user_id=p.telegram_user_id AND e.chat_id=p.chat_id ORDER BY e.revision DESC LIMIT 10
  ) recent),'[]') AS events
FROM (SELECT 1) seed LEFT JOIN page p ON true LEFT JOIN online o USING(account,telegram_user_id)
LEFT JOIN telegram_reply_archives x USING(telegram_user_id,chat_id)
LEFT JOIN LATERAL (SELECT count(*)::int AS markers FROM telegram_deferred_replies r
  WHERE r.telegram_user_id=p.telegram_user_id AND r.chat_id=p.chat_id) q ON true
LEFT JOIN telegram_history_cursors h ON h.telegram_user_id=p.telegram_user_id AND h.chat_id=p.chat_id AND h.topic_id=0
ORDER BY p.first_failed_at DESC,p.account,p.chat_id`;

export class AccessRegistry implements GroupAccess {
  readonly #pool: Pool;
  readonly #online: () => Session[];
  readonly #refresh: (session: Session) => void;
  readonly #load: (session: Session) => number | null;

  constructor(pool: Pool, sessions: () => Session[], refresh: (session: Session) => void,
    load: (session: Session) => number | null = () => 0) {
    this.#pool = pool;
    this.#online = sessions;
    this.#refresh = refresh;
    this.#load = load;
  }

  #sessions() {
    const list = this.#online();
    return [list.map(s=>s.accountName),list.map(s=>s.userId),list.map(this.#load)];
  }

  async list(filter: string, search: string, offset: number) {
    if (!filters.has(filter)) throw failure('INVALID_ARGUMENT');
    const {rows} = await this.#pool.query<AccessRow & {total: number}>(listing,
      [...this.#sessions(),search,filter,sourcePageSize,offset]);
    const unavailableGroups = rows.filter(row=>row.accountName).map(({total: _total,...row})=>({
      ...row, firstFailedAt:row.firstFailedAt.toISOString(), lastCheckedAt:row.lastCheckedAt?.toISOString() ?? '',
      nextCheckAt:row.nextCheckAt?.toISOString() ?? '',
    }));
    return { accessRegistry:true, sources:[], total:rows[0]?.total ?? 0, unavailableGroups };
  }

  async control(input: Command) {
    const {accountName,userId,chatId,revision,action} = input;
    const [version,replacement,...extra] = revision.split(':');
    if (extra.length || !isPositiveId(version) || !(replacement==='0' || isPositiveId(replacement))) throw failure('INVALID_ARGUMENT');
    if (action==='access_check') {
      if (!this.#online().some(s=>s.accountName===accountName && s.userId===userId)) throw failure('FAILED_PRECONDITION');
      const result = await this.#pool.query(`UPDATE telegram_unavailable_groups g
        SET next_check_at=now()+interval '1 minute',revision=DEFAULT
        FROM telegram_accounts a WHERE g.account=$1 AND g.telegram_user_id=$2 AND g.chat_id=$3 AND g.revision=$4
          AND a.account=g.account AND a.telegram_user_id=g.telegram_user_id AND g.status<>'recovered'
          AND NOT EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=g.account AND t.chat_id=g.chat_id
            AND ${unconfirmedApproval})
          AND (g.next_check_at IS NULL OR g.next_check_at<=now())`,[accountName,userId,chatId,version]);
      if (!result.rowCount) throw failure('ABORTED');
      this.#refresh({accountName,userId});
    } else if (action==='reassign' && replacement!=='0') {
      await transaction(this.#pool, db=>this.#transfer(db,input,version,replacement));
    } else throw failure('INVALID_ARGUMENT');
    return {};
  }

  async #transfer(db: PoolClient, input: Identity, version: string, replacement: string) {
    const {accountName,userId,chatId} = input;
    const owner = this.#online().find(s=>s.userId===replacement);
    if (!owner || userId===replacement) throw failure('FAILED_PRECONDITION');
    await db.query(`SELECT pg_advisory_xact_lock(${lockSql.distribution})`);
    for (const name of [accountName,owner.accountName].sort()) {
      const {rows} = await db.query<{ok:boolean}>(`SELECT pg_try_advisory_xact_lock(${lockSql.account}) AS ok`,[name]);
      if (!rows[0]?.ok) throw failure('ABORTED');
      await lockMembershipPublication(db,name);
    }
    const result = await db.query(`WITH ${online}, verified AS (
      SELECT c.account,c.synced_at,g.chat_id FROM telegram_unavailable_groups g
      JOIN telegram_accounts a USING(account,telegram_user_id)
      JOIN LATERAL (${candidate}) c ON true
      WHERE g.account=$4 AND g.telegram_user_id=$5 AND g.chat_id=$6 AND g.revision=$7 AND c.telegram_user_id=$8
        AND c.account=$9 AND ${clearance} FOR UPDATE OF g
    )
    UPDATE telegram_join_targets t SET account=v.account,status='already_member',join_failures=0,
      membership_observed_at=v.synced_at,recheck_membership=false FROM verified v
    WHERE t.account=$4 AND t.chat_id=v.chat_id AND t.status IN ('joined','already_member')`,
    [...this.#sessions(),accountName,userId,chatId,version,replacement,owner.accountName]);
    if (!result.rowCount) throw failure('ABORTED');
    await db.query(`UPDATE telegram_unavailable_groups SET replacement_account=$1,reason='reassigned',
      last_checked_at=clock_timestamp(),revision=DEFAULT WHERE telegram_user_id=$2 AND chat_id=$3`,
    [owner.accountName,userId,chatId]);
  }
}
