import { replyQueue, sourceReplyQueue, replySubtotals } from './reply-queue.ts';
import { missingMembership, unconfirmedApproval } from '../../db/reply-access.ts';
import { CollectionMetrics } from './collection-metrics.ts';
import type { Pool } from 'pg';
import { transaction } from '../../db/pool.js';
import { failure } from '../../errors.js';
import { replyPageSize } from '../../config/telegram.js';
import { sourcePageSize } from './ports.ts';
import type { DeferredInfo, Identity, Command, Setting, Source, SourceStore } from './ports.ts';

const identity = `m.account AS "accountName", s.telegram_user_id::text AS "userId", m.chat_id::text AS "chatId",
  coalesce(o.ignore_edits,false) AS "ignoreEdits", coalesce(o.mode, 'all') AS mode, coalesce(o.revision,0)::text AS revision`;
const membership = `FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
  LEFT JOIN telegram_source_modes o ON o.account=m.account AND o.telegram_user_id=s.telegram_user_id AND o.chat_id=m.chat_id`;
// A first scan can precede registration. Never expose a different account's
// queue or accept commands through an old snapshot after a name is reused.
const currentIdentity = `NOT EXISTS (SELECT FROM telegram_accounts a
  WHERE (a.account=s.account AND a.telegram_user_id<>s.telegram_user_id)
    OR (a.telegram_user_id=s.telegram_user_id AND a.account<>s.account))`;

export class PostgresSources implements SourceStore {
  #pool: Pool;
  readonly #metrics: CollectionMetrics;
  constructor(pool: Pool) { this.#pool = pool; this.#metrics = new CollectionMetrics(pool); }

  metrics() { return this.#metrics.read(); }

  async deferred({ accountName, userId, chatId }: Identity, afterId: number) {
    const limit = 20;
    const { rows } = await this.#pool.query<DeferredInfo>(`WITH ${sourceReplyQueue}, related AS (
        SELECT dependency_id,count(*)::int AS total FROM reply_queue
        WHERE dependency_id IS NOT NULL AND queue_state<>'archived' GROUP BY dependency_id
      )
      SELECT q.message_id AS "messageId", q.queue_state AS "queueState",
        coalesce(q.parent_message_id,0) AS "parentId", coalesce(q.root_message_id,0) AS "rootId",
        coalesce(related.total,0) AS "relatedReplies",
        CASE WHEN q.queue_state='review_wait' THEN to_char(q.review_after AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE '' END AS "reviewAfter",
        q.edited,q.attempts,q.last_reason AS reason, coalesce(q.check_stage,'') AS stage,
        coalesce(q.check_result,'') AS result,coalesce(q.telegram_error,'') AS rpc,
        coalesce(to_char(q.checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'') AS "checkedAt",
        CASE WHEN q.queue_state='active' THEN coalesce(to_char(q.scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'')
          ELSE '' END AS "retryAt"
      FROM reply_queue q LEFT JOIN related USING(dependency_id) JOIN telegram_accounts a USING(telegram_user_id)
      WHERE a.account=$1 AND q.telegram_user_id=$2 AND q.chat_id=$3 AND q.message_id>$4
        AND (q.queue_state='archived' OR EXISTS (SELECT FROM telegram_membership_snapshots s
          WHERE s.account=a.account AND s.telegram_user_id=q.telegram_user_id)
        OR EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=a.account AND t.chat_id=q.chat_id
          AND t.target_kind IN ('username','invite_hash') AND (t.status IN ('awaiting_approval','failed')
          OR (t.status='joining' AND t.join_failures>0))))
      ORDER BY q.message_id LIMIT $5`, [accountName, userId, chatId, afterId, limit + 1]);
    return { items: rows.slice(0, limit), hasMore: rows.length > limit };
  }

  async settings() {
    return (await this.#pool.query<Setting>(`SELECT ${identity} ${membership}
      WHERE o.mode IS NOT NULL AND ${currentIdentity}`)).rows;
  }

  async list(search: string, offset: number) {
    const result = await this.#pool.query<Source>(`WITH ${replyQueue}, available AS (
      SELECT m.account, m.chat_id, m.title, m.username, s.telegram_user_id, ''::text AS access_status
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      WHERE ${currentIdentity}
      UNION ALL
      SELECT t.account,t.chat_id,CASE WHEN t.target_kind='username' THEN '@'||t.target_value ELSE t.chat_id::text END,
        '',a.telegram_user_id,t.status
      FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
      WHERE t.chat_id IS NOT NULL AND t.target_kind IN ('username','invite_hash')
        AND (t.status IN ('awaiting_approval','failed') OR (t.status='joining' AND t.join_failures>0))
        AND EXISTS (SELECT FROM telegram_deferred_replies q WHERE q.telegram_user_id=a.telegram_user_id AND q.chat_id=t.chat_id)
        AND NOT EXISTS (SELECT FROM telegram_memberships m JOIN telegram_membership_snapshots s USING(account)
          WHERE m.account=a.account AND s.telegram_user_id=a.telegram_user_id AND m.chat_id=t.chat_id)
      UNION ALL
      SELECT t.account,t.chat_id,coalesce(nullif(t.title,''),CASE WHEN t.target_kind='username'
        THEN '@'||t.target_value ELSE t.chat_id::text END),'',a.telegram_user_id,'membership_missing'
      FROM telegram_join_targets t JOIN telegram_accounts a USING(account) WHERE ${missingMembership}
    ), sources AS (
      SELECT DISTINCT ON (account,chat_id,telegram_user_id) * FROM available
      ORDER BY account,chat_id,telegram_user_id,(access_status='') DESC,(access_status='awaiting_approval') DESC,access_status,title
    ), all_sources AS (
      SELECT * FROM sources
      UNION ALL
      SELECT a.account,q.chat_id,q.chat_id::text,'',q.telegram_user_id,'detached'
      FROM reply_access q JOIN telegram_accounts a USING(telegram_user_id)
      WHERE (q.access='archived' OR EXISTS (SELECT FROM telegram_membership_snapshots s
        WHERE s.account=a.account AND s.telegram_user_id=a.telegram_user_id))
        AND NOT EXISTS
        (SELECT FROM sources x WHERE x.telegram_user_id=q.telegram_user_id AND x.chat_id=q.chat_id)
    ), filtered AS (
      SELECT m.* FROM all_sources m
      WHERE $1='' OR strpos(lower(concat_ws(' ',m.account,m.title,m.username,m.chat_id)), lower($1)) > 0
    ), page AS (
      SELECT * FROM filtered ORDER BY account, chat_id LIMIT $3 OFFSET $2
    ), reasons AS (
      SELECT telegram_user_id, chat_id, last_reason, count(*) AS entries
      FROM reply_queue GROUP BY telegram_user_id, chat_id, last_reason
    ), totals AS (
      SELECT telegram_user_id, chat_id, ${replySubtotals}, count(*)::int AS entries,
        count(*) FILTER (WHERE queue_state='active' AND attempts >= 8)::int AS recovering,
        to_char(min(scheduled_at) FILTER (WHERE queue_state='active' AND scheduled_at > now())
          AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS next_at
      FROM reply_queue GROUP BY telegram_user_id, chat_id
    ), replies AS (
      SELECT totals.*, entries-"archivedReplies"-"protectedReplies"-"beforeJoinReplies"-"exhaustedReplies" AS pending, reasons
      FROM totals JOIN (
        SELECT telegram_user_id, chat_id, jsonb_object_agg(last_reason,entries) AS reasons
        FROM reasons GROUP BY telegram_user_id, chat_id
      ) grouped USING(telegram_user_id,chat_id)
    )
    SELECT m.account AS "accountName", m.telegram_user_id::text AS "userId", m.chat_id::text AS "chatId",
      CASE WHEN access.access='archived' OR x.chat_id IS NOT NULL THEN 'archived'
        WHEN access.access='awaiting_approval' THEN 'awaiting_approval'
        WHEN access.membership_missing THEN 'membership_missing'
        WHEN access.access='unavailable' AND m.access_status IN ('joining','failed') THEN 'detached'
        ELSE m.access_status END AS "accessStatus", coalesce(o.mode, 'all') AS mode, coalesce(o.ignore_edits,false) AS "ignoreEdits",
      coalesce(o.revision,0)::text AS revision, coalesce(page.title,'') AS title, coalesce(c.paused,false) AS paused,
      EXISTS (SELECT FROM telegram_discussion_cursors v
        JOIN chat_capture_settings linked ON linked.account=m.account AND linked.telegram_user_id=m.telegram_user_id
          AND linked.chat_id=v.group_id
        JOIN capture_scenarios other ON other.id=linked.scenario_id
        WHERE v.telegram_user_id=m.telegram_user_id AND v.channel_id=m.chat_id AND p.id IS NOT NULL
          AND v.started_at=(SELECT max(dc.started_at) FROM telegram_discussion_cursors dc
            WHERE dc.telegram_user_id=m.telegram_user_id AND dc.channel_id=m.chat_id)
          AND other.collection_id<>p.collection_id) AS conflict,
      CASE WHEN page.account IS NULL THEN '' ELSE coalesce(p.name,'') END AS scenario,
      coalesce(counts."reviewWaitReplies",0) AS "reviewWaitReplies",
      coalesce(counts."protectedReplies",0) AS "protectedReplies", coalesce(counts."beforeJoinReplies",0) AS "beforeJoinReplies",
      coalesce(counts."missingRoots",0) AS "missingRoots", coalesce(counts."dependentReplies",0) AS "dependentReplies",
      coalesce(counts."overdueReplies",0) AS "dueReplies", coalesce(counts.recovering,0) AS recovering,
      coalesce(counts.next_at,'') AS "nextReplyAt", coalesce(counts."archivedReplies",0) AS "archivedReplies",
      (SELECT jsonb_build_object('boundaryReason',b.reason,'retryAt',floor(extract(epoch FROM b.retry_at)*1000))
          FROM telegram_collection_holds b WHERE b.telegram_user_id=m.telegram_user_id
          AND b.source='history:'||m.chat_id||':0') AS "historyBoundary",
        coalesce(counts.reasons,'{}') AS "replyReasons",
      coalesce(counts.pending,0) AS pending, coalesce(counts."exhaustedReplies",0) AS exhausted, coalesce(h.cursor::text,'') AS "historyCursor"
      FROM filtered m
      LEFT JOIN page USING (account, chat_id, telegram_user_id)
      LEFT JOIN telegram_source_modes o USING (account, chat_id, telegram_user_id)
      LEFT JOIN reply_access access USING (telegram_user_id, chat_id)
      LEFT JOIN telegram_reply_archives x USING (telegram_user_id, chat_id)
      LEFT JOIN replies counts USING (telegram_user_id, chat_id)
      LEFT JOIN telegram_history_cursors h ON h.telegram_user_id=page.telegram_user_id AND h.chat_id=page.chat_id AND h.topic_id=0
      LEFT JOIN chat_capture_settings c ON c.account=m.account AND c.chat_id=m.chat_id AND c.telegram_user_id=m.telegram_user_id
      LEFT JOIN capture_scenarios p ON p.id=c.scenario_id
      ORDER BY m.account, m.chat_id`, [search, offset, sourcePageSize]);
    return result.rows;
  }

  change({ accountName, userId, chatId, revision, action }: Command) {
    return transaction(this.#pool, async db => {
      const key = [accountName, userId, chatId];
      const lock = await db.query(`SELECT 1 FROM telegram_membership_snapshots s JOIN telegram_memberships m USING(account)
        WHERE s.account=$1 AND s.telegram_user_id=$2 AND m.chat_id=$3 AND ${currentIdentity}
          AND NOT EXISTS (SELECT FROM telegram_reply_archives WHERE telegram_user_id=$2 AND chat_id=$3)
          AND NOT EXISTS (SELECT FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
            WHERE a.account=$1 AND t.chat_id=$3 AND ${unconfirmedApproval})
          FOR UPDATE OF s,m`, key);
      if (!lock.rowCount) throw failure('ABORTED');
      const current = await db.query<{ revision: string }>(`SELECT revision::text FROM telegram_source_modes
        WHERE account=$1 AND telegram_user_id=$2 AND chat_id=$3`, key);
      if ((current.rows[0]?.revision ?? '0') !== revision) throw failure('ABORTED');
      if (action === 'check' || action === 'retry') {
        const blocked = await db.query(`SELECT 1 FROM chat_capture_settings
          WHERE account=$1 AND telegram_user_id=$2 AND chat_id=$3 AND paused
          UNION ALL SELECT 1 FROM telegram_source_modes
          WHERE account=$1 AND telegram_user_id=$2 AND chat_id=$3 AND mode='off'`, key);
        if (blocked.rowCount) throw failure('FAILED_PRECONDITION');
      }
      if (action === 'check') return;
      if (action === 'retry') {
        // The membership lock serializes operators. A pending manual pass owns
        // this source until the reader settles its last item, even across restarts.
        await db.query(`WITH batch AS (
          SELECT message_id, revision, (row_number() OVER (ORDER BY message_id)-1)/$3::bigint AS slot
          FROM telegram_reply_schedule
          WHERE telegram_user_id=$1 AND chat_id=$2 AND retry_at IS NULL AND NOT review_pending
            AND attempts>=8 AND review_after IS NULL AND archive_state IS NULL
            AND NOT EXISTS (SELECT 1 FROM telegram_reply_schedule
              WHERE telegram_user_id=$1 AND chat_id=$2 AND archive_state IS NULL AND attempts>=8 AND (retry_at IS NOT NULL OR review_pending))
        )
        UPDATE telegram_deferred_replies q SET revision=DEFAULT, safety_reviewed=true, retry_at=now()+batch.slot*interval '1 minute'
        FROM batch WHERE q.telegram_user_id=$1 AND q.chat_id=$2 AND q.message_id=batch.message_id
          AND q.revision=batch.revision AND q.retry_at IS NULL`, [userId, chatId, replyPageSize]);
        return;
      }
      if (action === 'edits_on' || action === 'edits_off') {
        await db.query(`INSERT INTO telegram_source_modes(account,telegram_user_id,chat_id,mode,ignore_edits)
          VALUES ($1,$2,$3,'all',$4) ON CONFLICT (account,telegram_user_id,chat_id)
          DO UPDATE SET ignore_edits=excluded.ignore_edits, revision=excluded.revision`, [...key, action === 'edits_off']);
        return;
      }
      await db.query(`INSERT INTO telegram_source_modes(account,telegram_user_id,chat_id,mode)
        VALUES ($1,$2,$3,$4) ON CONFLICT (account,telegram_user_id,chat_id)
        DO UPDATE SET mode=excluded.mode, revision=excluded.revision`, [...key, action]);
    });
  }
}
