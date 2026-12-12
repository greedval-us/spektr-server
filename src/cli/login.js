import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { sessionDirectory, sessionSuffix, telegramCredentials, validateAccountName } from '../config/index.js';
import { writeNewSecret } from '../config/secrets.js';
import { hasFileError } from '../config/file-errors.ts';
import { createPool, migrate } from '../db/index.js';
import { createTelegramErrorRecorder } from '../modules/sessions/infrastructure/postgres/telegram-errors.js';
import { createGuardedLogin } from '../modules/sessions/infrastructure/telegram/login-guard.js';
import { validFloodWaitSeconds } from '../telegram/flood-wait.js';

async function login() {
  const name = validateAccountName(process.argv[2]);
  const { apiId, apiHash } = telegramCredentials(process.env);
  const directory = sessionDirectory(process.env);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name + sessionSuffix);
  try {
    await access(path);
    throw new Error(`Сессия ${name} уже существует`);
  } catch (error) {
    if (!hasFileError(error, 'ENOENT')) throw error;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Для входа запустите команду в интерактивном терминале');
  }

  // readline handles line editing, while this stream suppresses echo for secrets.
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (hidden) done();
      else process.stdout.write(chunk, encoding, done);
    },
  });
  const terminal = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  terminal.on('close', () => cancel.abort());
  terminal.on('SIGINT', () => terminal.close());
  /** @param {string} prompt */
  async function ask(prompt, secret = false) {
    hidden = secret;
    process.stdout.write(prompt);
    try {
      return await terminal.question('', { signal: cancel.signal });
    } finally {
      if (hidden) process.stdout.write('\n');
      hidden = false;
    }
  }
  /** @typedef {import('../modules/sessions/ports/accounts.ts').LoginRequest['ask']} Ask */
  /** @satisfies {Record<Parameters<Ask>[0], string>} */
  const prompts = {
    PHONE_CODE: 'Код входа из Telegram: ',
    PASSWORD: 'Пароль двухэтапной аутентификации: ',
    EMAIL_ADDRESS: 'Почта для входа: ',
    EMAIL_CODE: 'Код из письма: ',
  };
  const pool = createPool(process.env.DATABASE_URL || undefined);
  try {
    try { await migrate(pool); }
    catch { throw new Error('Не удалось подготовить PostgreSQL для входа. Проверьте подключение к базе Spektr.'); }
    const authorize = createGuardedLogin(pool, { directory, recordError: createTelegramErrorRecorder(pool) });
    const phoneNumber = await ask('Номер телефона с кодом страны: ');
    /** @type {Ask} */
    const challenge = kind => ask(prompts[kind], kind !== 'EMAIL_ADDRESS');
    const session = await authorize({
      apiId, apiHash, accountName: name, phoneNumber, signal: cancel.signal,
      ask: challenge,
    });
    await writeNewSecret(path, session);
    console.info(`Сессия ${name} сохранена. Подключите её через gRPC ConnectSession или перезапустите сервер.`);
  } finally {
    terminal.close();
    await pool.end();
  }
}

login().catch(/** @param {unknown} error */ error => {
  const seconds = error && typeof error === 'object' && 'retryAfterSeconds' in error ? error.retryAfterSeconds : undefined;
  if (validFloodWaitSeconds(seconds) && seconds > 0) {
    console.error(`Telegram ограничил число попыток. Повторите вход через ${seconds} с.`);
  } else {
    console.error(error instanceof Error ? error.message : 'Не удалось войти в Telegram.');
  }
  process.exitCode = 1;
});
