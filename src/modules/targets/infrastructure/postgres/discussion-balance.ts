import type { Pool } from 'pg';
import { transaction } from '../../../../db/pool.js';
import { clearance } from '../../../../db/join-clearance.js';
import { telegramConfig } from '../../../../config/telegram.js';
import { commentDeadlineSeconds } from '../../domain/capacity-policy.ts';

type Proposal = {
  targetId: string; owner: string; candidate: string;
  ownerAgeSeconds: number; candidateAgeSeconds: number;
  ownerSweepSeconds: number; candidateSweepSeconds: number;
};

// An offline review of overlapping collection, never an instruction to join or
// leave a chat. Charge each reader the last measured cost of its current feeds.
// A current snapshot alone cannot prove access to the linked discussion.
export function planDiscussionBalance(pool: Pool) {
  return transaction(pool, async db => {
    await db.query('SET TRANSACTION READ ONLY');
    await db.query("SET LOCAL statement_timeout = '15s'");
    const {rows} = await db.query<Proposal>(`
      WITH readers AS (
        SELECT a.account,h.channel_id,h.group_id,
          ceil(extract(epoch FROM now()-h.checked_at))::int AS age,
          ceil(sum(h.duration_ms) OVER reader / 1000.0)::int AS sweep,
          max(now()-h.checked_at) OVER reader AS oldest,
          bool_and(h.duration_ms IS NOT NULL) OVER reader AS measured,
          coalesce(mode.mode,'all') AS mode,c.scenario_id
        FROM telegram_accounts a JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
        JOIN telegram_memberships m USING(account)
        JOIN telegram_discussion_hints h ON h.telegram_user_id=a.telegram_user_id AND h.channel_id=m.chat_id
        LEFT JOIN telegram_source_modes mode ON mode.account=a.account AND mode.telegram_user_id=a.telegram_user_id
          AND mode.chat_id=h.channel_id
        LEFT JOIN chat_capture_settings c ON c.account=a.account AND c.telegram_user_id=a.telegram_user_id
          AND c.chat_id=h.channel_id
        WHERE m.kind='channel' AND s.synced_at BETWEEN now()-$1*interval '1 millisecond' AND now()
          AND h.checked_at<=now() AND (m.monitoring_started_at IS NULL OR h.checked_at>=m.monitoring_started_at)
          AND ${clearance} AND NOT coalesce(c.paused,false)
          AND NOT EXISTS (SELECT FROM telegram_unread_waits w WHERE w.telegram_user_id=a.telegram_user_id AND w.blocked_until>now())
          AND NOT EXISTS (SELECT FROM telegram_account_restrictions r WHERE r.telegram_user_id=a.telegram_user_id)
          AND NOT EXISTS (SELECT FROM telegram_unavailable_groups g WHERE g.telegram_user_id=a.telegram_user_id
            AND g.chat_id IN (h.channel_id,h.group_id) AND g.status<>'recovered')
          AND NOT EXISTS (SELECT FROM telegram_source_modes z WHERE z.telegram_user_id=a.telegram_user_id
            AND z.chat_id IN (h.channel_id,h.group_id) AND z.mode IN ('off','messages'))
          AND NOT EXISTS (SELECT FROM chat_capture_settings z WHERE z.telegram_user_id=a.telegram_user_id
            AND z.chat_id=h.group_id AND (z.paused OR z.scenario_id IS DISTINCT FROM c.scenario_id))
        WINDOW reader AS (PARTITION BY a.telegram_user_id)
      )
      SELECT DISTINCT ON (t.chat_id) t.id::text AS "targetId",src.account AS owner,dst.account AS candidate,
        src.age AS "ownerAgeSeconds",dst.age AS "candidateAgeSeconds",
        src.sweep AS "ownerSweepSeconds",dst.sweep AS "candidateSweepSeconds"
      FROM telegram_join_targets t JOIN readers src ON src.account=t.account AND src.channel_id=t.chat_id
      JOIN readers dst USING(channel_id,group_id)
      WHERE t.status IN ('joined','already_member') AND NOT t.recheck_membership
        AND src.account<>dst.account AND dst.mode=src.mode AND dst.scenario_id IS NOT DISTINCT FROM src.scenario_id
        AND src.measured AND dst.measured AND src.age>300 AND dst.age<=300
        AND dst.sweep<src.sweep AND dst.sweep<$2 AND dst.oldest<$2*interval '1 second'
        AND NOT EXISTS (SELECT FROM telegram_target_removals r WHERE r.chat_id=t.chat_id AND r.status<>'removed')
        AND NOT EXISTS (SELECT FROM telegram_join_targets j WHERE j.chat_id=t.chat_id
          AND j.status IN ('assigned','joining','awaiting_approval'))
      ORDER BY t.chat_id,dst.sweep,dst.age,dst.account COLLATE "C",t.id`,
    [telegramConfig.membershipFreshnessMs, commentDeadlineSeconds]);
    return rows;
  });
}
