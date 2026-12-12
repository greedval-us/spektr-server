import { APPROVAL_CODE_PATTERN, PROOF_HASH_PATTERN } from '../config/client-access.js';
import { createPool } from '../db/pool.js';
import { createClientAccess } from '../grpc/client-access.js';

const [input, expectedProofHash] = process.argv.slice(2);
const code = input?.toUpperCase() ?? '';
if (!APPROVAL_CODE_PATTERN.test(code) || (expectedProofHash !== undefined && !PROOF_HASH_PATTERN.test(expectedProofHash))
    || process.argv.length > 4) {
  console.error('Укажите восьмизначный код, показанный в клиенте Spektr.');
  process.exitCode = 2;
} else {
  const pool = createPool(process.env.DATABASE_URL || undefined);
  try {
    if (await createClientAccess(pool).approve(code, expectedProofHash)) {
      console.log('Доступ для клиента подтверждён.');
    } else {
      console.error('Заявка не найдена или срок её действия истёк.');
      process.exitCode = 1;
    }
  } catch {
    console.error('Не удалось подтвердить заявку. Проверьте, что сервер запущен.');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
