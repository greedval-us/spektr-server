import { createPool } from '../db/pool.js';
import { recoverReplies } from '../modules/monitoring/reply-recovery.ts';

const [mode, ...args] = process.argv.slice(2);
const digest = mode === '--apply' ? args.shift() : undefined;
if (mode !== '--plan' && !(mode === '--apply' && /^[a-f0-9]{64}$/.test(digest ?? ''))) {
  console.error('recover-replies.js --plan ACCOUNT... | --apply SHA256 ACCOUNT...');
  process.exitCode = 2;
} else {
  const pool = createPool(process.env.DATABASE_URL || undefined);
  try {
    console.log(JSON.stringify(await recoverReplies(pool, args, digest), null, 2));
  } catch {
    console.error('Восстановление не подтверждено. Проверьте подключение и повторите --plan.');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
