import type { Pool } from 'pg';
import type { BatchEntry, ParsedReference } from '../../domain/target.ts';
import type { PendingBatch } from '../../ports/repository.ts';
import { transaction } from '../../../../db/pool.js';
import { failure } from '../../../../errors.js';

class NeedsReconciliation extends Error {
  readonly references: ParsedReference[];

  constructor(references: ParsedReference[]) {
    super('Target batch needs individual reconciliation');
    this.references = references;
  }
}

// Fast path only for unassigned references without any membership evidence.
// Locks from the upsert are held through the separate removal/coverage check.
// A definite rollback lets the regular importer preserve alias and prefix semantics.
export async function insertPendingBatch(pool: Pool, entries: BatchEntry[], cancelled: () => boolean): Promise<PendingBatch> {
  try {
    return await transaction(pool, async client => {
      if (cancelled()) throw failure('CANCELLED');
      const { rows } = await client.query<ParsedReference & { id: string; existing: boolean }>(`
        INSERT INTO telegram_join_targets (target_kind, target_value)
        SELECT kind, value FROM jsonb_to_recordset($1::jsonb) AS input(kind text, value text, ordinal int)
        ORDER BY ordinal
        ON CONFLICT (target_kind, target_value) DO UPDATE SET target_value = EXCLUDED.target_value
        RETURNING id, (xmax <> 0) AS existing, target_kind AS kind, target_value AS value`, [JSON.stringify(entries)]);
      const { rows: conflicts } = await client.query<ParsedReference>(`
        SELECT t.target_kind AS kind, t.target_value AS value
        FROM telegram_join_targets t WHERE t.id = ANY($1::bigint[]) AND (
          t.status <> 'pending' OR t.chat_id IS NOT NULL
          OR EXISTS (SELECT FROM telegram_target_removals r
            WHERE r.status <> 'removed' AND r.target_kind = t.target_kind AND r.target_value = t.target_value)
          OR (t.target_kind = 'username' AND EXISTS (SELECT FROM telegram_memberships m
            WHERE m.username <> '' AND lower(m.username COLLATE "C") = t.target_value))
        )`, [rows.map(row => row.id)]);
      if (cancelled()) throw failure('CANCELLED');
      if (conflicts.length) throw new NeedsReconciliation(conflicts);
      return rows;
    });
  } catch (error) {
    if (error instanceof NeedsReconciliation) return { reconcile: error.references };
    if (error && typeof error === 'object' && 'code' in error && error.code === '40P01') return null;
    throw error;
  }
}
