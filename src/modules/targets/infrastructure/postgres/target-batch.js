import { transaction } from '../../../../db/pool.js';
import { failure } from '../../../../errors.js';

class NeedsReconciliation extends Error {}

// Fast path only for unassigned references without any membership evidence.
// Locks from the upsert are held through the separate removal/coverage check.
// A definite rollback lets the regular importer preserve alias and prefix semantics.
export async function insertPendingBatch(pool, entries, cancelled) {
  try {
    return await transaction(pool, async client => {
      if (cancelled()) throw failure('CANCELLED');
      const { rows } = await client.query(`
        INSERT INTO telegram_join_targets (target_kind, target_value)
        SELECT kind, value FROM jsonb_to_recordset($1::jsonb) AS input(kind text, value text, ordinal int)
        ORDER BY ordinal
        ON CONFLICT (target_kind, target_value) DO UPDATE SET target_value = EXCLUDED.target_value
        RETURNING id, target_kind AS kind, target_value AS value, status, chat_id`, [JSON.stringify(entries)]);
      if (rows.some(row => row.status !== 'pending' || row.chat_id != null)) throw new NeedsReconciliation();
      const { rowCount } = await client.query(`
        SELECT 1 FROM telegram_join_targets t WHERE t.id = ANY($1::bigint[]) AND (
          EXISTS (SELECT FROM telegram_target_removals r
            WHERE r.status <> 'removed' AND r.target_kind = t.target_kind AND r.target_value = t.target_value)
          OR (t.target_kind = 'username' AND EXISTS (SELECT FROM telegram_memberships m
            WHERE m.username <> '' AND lower(m.username COLLATE "C") = t.target_value))
        ) LIMIT 1`, [rows.map(row => row.id)]);
      if (cancelled()) throw failure('CANCELLED');
      if (rowCount) throw new NeedsReconciliation();
      return rows;
    });
  } catch (error) {
    if (error instanceof NeedsReconciliation || error.code === '40P01') return null;
    throw error;
  }
}
