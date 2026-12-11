import { failure } from '../errors.js';
import { transaction } from './pool.js';

// This small revision list is also the recovery path for changes made by another process.
export async function captureRevisions(db, accounts) {
  const { rows } = await db.query(`
    SELECT account, capture_revision AS revision FROM telegram_membership_snapshots
    WHERE capture_revision > 0 AND ($1::text[] IS NULL OR account=ANY($1))`, [accounts ?? null]);
  return new Map(rows.map(row => [row.account, row.revision]));
}

export async function loadCapturePolicies(db, accounts) {
  const { rows } = await db.query(`
    SELECT c.account, c.telegram_user_id AS "userId", c.chat_id AS "chatId", c.paused,
      p.collection_id AS "collectionId", p.min_priority AS "minPriority"
    FROM chat_capture_settings c JOIN telegram_membership_snapshots s USING (account, telegram_user_id)
    LEFT JOIN capture_scenarios p ON p.id=c.scenario_id
    WHERE c.account=ANY($1::text[])`, [accounts]);
  return Map.groupBy(rows, row => row.account);
}

export async function changeCapture(pool, operation, input, changes) {
  try {
    return await transaction(pool, async db => {
      const { result, accounts } = await operation(db, input);
      return { result, updates: await changes(db, accounts) };
    });
  } catch (error) {
    if (error.code === '23505') throw failure('ALREADY_EXISTS');
    if (error.code === '23503') throw failure('NOT_FOUND');
    throw error;
  }
}
