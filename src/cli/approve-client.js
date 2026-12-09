import { createPool } from '../db/pool.js';
import { createClientAccess } from '../grpc/client-access.js';

const [code, expectedProofHash] = process.argv.slice(2);
if (!/^[a-f0-9]{8}$/i.test(code ?? '') || (expectedProofHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedProofHash))
    || process.argv.length > 4) {
  console.error('Укажите восьмизначный код, показанный в клиенте Spektr.');
  process.exitCode = 2;
} else {
  const pool = createPool(process.env.DATABASE_URL || undefined);
  try {
    if (await createClientAccess(pool).approve(code.toUpperCase(), expectedProofHash)) {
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
