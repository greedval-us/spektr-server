// @ts-check
import { createPool } from '../db/pool.js';
import { planDiscussionBalance } from '../modules/targets/infrastructure/postgres/discussion-balance.ts';

if (process.argv.length !== 2) {
  console.error('plan-discussion-balance.js');
  process.exitCode = 2;
} else {
  const pool = createPool(process.env.DATABASE_URL || undefined);
  try {
    console.log(JSON.stringify(await planDiscussionBalance(pool), null, 2));
  } catch {
    console.error('Не удалось проверить распределение. Проверьте подключение и версию базы Spektr.');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
