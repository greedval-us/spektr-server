import type { Pool } from 'pg';
import { BoundaryRegistry, type Boundary } from '../../domain/boundary-registry.ts';
import { logEvent } from '../../../../shared/logger.ts';

export async function collectionHolds(pool: Pool, account: string, userId: string) {
  const { rows } = await pool.query<Boundary>(`SELECT revision::text, source, start_second AS start, position_id AS cursor, upper_probe AS upper,
    reason, attempt, (extract(epoch FROM retry_at)*1000)::float8 AS "retryAt"
    FROM telegram_collection_holds WHERE telegram_user_id=$1`, [userId]);
  return new BoundaryRegistry(account, rows, {
    async put(row, revision) {
      const params = [userId,row.source,row.start,row.cursor,row.reason,row.attempt,row.retryAt,row.upper];
      const command = revision
        ? `UPDATE telegram_collection_holds SET start_second=$3,position_id=$4,reason=$5,attempt=$6,
           retry_at=to_timestamp($7::double precision/1000),upper_probe=$8,revision=DEFAULT
           WHERE telegram_user_id=$1 AND source=$2 AND revision=$9`
        : `INSERT INTO telegram_collection_holds
           (telegram_user_id,source,start_second,position_id,reason,attempt,retry_at,upper_probe)
           VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7::double precision/1000),$8)
           ON CONFLICT (telegram_user_id,source) DO NOTHING`;
      const result = await pool.query<{revision:string}>(command + ' RETURNING revision::text',
        revision ? [...params,revision] : params);
      return result.rows[0]?.revision ?? null;
    },
    async clear(source, revision) {
      await pool.query('DELETE FROM telegram_collection_holds WHERE telegram_user_id=$1 AND source=$2 AND revision=$3',
        [userId,source,revision]);
    },
  }, Date.now, (accountName, { reason, attempt }) =>
    logEvent('telegram.discussion.seek.unresolved', { accountName, reason, attempt }));
}
