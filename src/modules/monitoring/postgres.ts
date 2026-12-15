import type { Pool } from 'pg';
import { transaction } from '../../db/pool.js';
import { failure } from '../../errors.js';
import { sourcePageSize } from './ports.ts';
import type { Command, Setting, Source, SourceStore } from './ports.ts';

const identity = `m.account AS "accountName", s.telegram_user_id::text AS "userId", m.chat_id::text AS "chatId",
  coalesce(o.ignore_edits,false) AS "ignoreEdits", coalesce(o.mode, 'all') AS mode, coalesce(o.revision,0)::text AS revision`;
const membership = `FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
  LEFT JOIN telegram_source_modes o ON o.account=m.account AND o.telegram_user_id=s.telegram_user_id AND o.chat_id=m.chat_id`;

export class PostgresSources implements SourceStore {
  #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async settings() {
    return (await this.#pool.query<Setting>(`SELECT ${identity} ${membership} WHERE o.mode IS NOT NULL`)).rows;
  }

  async list(search: string, offset: number) {
    const result = await this.#pool.query<Source>(`WITH filtered AS (
      SELECT m.account, m.chat_id, m.title, s.telegram_user_id
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      WHERE $1='' OR strpos(lower(concat_ws(' ',m.account,m.title,m.username,m.chat_id)), lower($1)) > 0
    ), page AS (
      SELECT * FROM filtered ORDER BY account, chat_id LIMIT $3 OFFSET $2
    ), replies AS (
      SELECT telegram_user_id, chat_id, count(retry_at)::int AS pending,
        count(*) FILTER (WHERE retry_at IS NULL)::int AS exhausted
      FROM telegram_deferred_replies GROUP BY telegram_user_id, chat_id
    )
    SELECT m.account AS "accountName", m.telegram_user_id::text AS "userId", m.chat_id::text AS "chatId",
      coalesce(o.mode, 'all') AS mode, coalesce(o.ignore_edits,false) AS "ignoreEdits",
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
      coalesce(counts.pending,0) AS pending, coalesce(counts.exhausted,0) AS exhausted, coalesce(h.cursor::text,'') AS "historyCursor"
      FROM filtered m
      LEFT JOIN page USING (account, chat_id, telegram_user_id)
      LEFT JOIN telegram_source_modes o USING (account, chat_id, telegram_user_id)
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
        WHERE s.account=$1 AND s.telegram_user_id=$2 AND m.chat_id=$3 FOR UPDATE OF s,m`, key);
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
        await db.query(`UPDATE telegram_deferred_replies SET revision=DEFAULT, attempts=0, retry_at=now()
          WHERE telegram_user_id=$1 AND chat_id=$2`, [userId, chatId]);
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
