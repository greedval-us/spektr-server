import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { telegramPages } from '../config/telegram.js';
import { transaction } from './pool.js';

export function readCatalogSnapshot(pool: Pool, action: (db: PoolClient) => Promise<void>): Promise<void> {
  return transaction(pool, async (db: PoolClient) => {
    // Hold the same snapshot across the header and all the following pages.
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return action(db);
  });
}

// SQL comes only from the two internal catalog readers. The non-holdable cursor
// closes on commit, rollback or cancellation, including a failed stream write.
export async function sendDirectory<T extends QueryResultRow>(
  db: PoolClient, sql: string, send: (rows: T[]) => Promise<void>,
) {
  await db.query('DECLARE catalog_rows NO SCROLL CURSOR FOR ' + sql);
  for (;;) {
    const { rows } = await db.query<T>(`FETCH FORWARD ${telegramPages.maxSize} FROM catalog_rows`);
    if (rows.length) await send(rows);
    if (rows.length < telegramPages.maxSize) break;
  }
  await db.query('CLOSE catalog_rows');
}
