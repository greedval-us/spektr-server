import type { Pool, PoolClient } from 'pg';
import type { PolicyRow } from '../../domain/capture.ts';

// This small revision list is also the recovery path for changes made by another process.
export async function captureRevisions(db: Pool | PoolClient, accounts?: string[]) {
  const { rows } = await db.query<{ account: string; revision: string }>(`
    SELECT account, capture_revision AS revision FROM telegram_membership_snapshots
    WHERE capture_revision > 0 AND ($1::text[] IS NULL OR account=ANY($1))`, [accounts ?? null]);
  return new Map(rows.map(row => [row.account, row.revision]));
}

export async function loadCapturePolicies(db: Pool | PoolClient, accounts: string[]) {
  const { rows } = await db.query<PolicyRow>(`
    SELECT c.account, c.telegram_user_id AS "userId", c.chat_id AS "chatId", c.paused,
      p.collection_id AS "collectionId", p.min_priority AS "minPriority"
    FROM chat_capture_settings c JOIN telegram_membership_snapshots s USING (account, telegram_user_id)
    LEFT JOIN capture_scenarios p ON p.id=c.scenario_id
    WHERE c.account=ANY($1::text[])`, [accounts]);
  return Map.groupBy(rows, row => row.account);
}
