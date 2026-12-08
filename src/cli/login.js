import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { sessionDirectory, telegramCredentials, validateAccountName } from '../config/index.js';
import { writeNewSecret } from '../config/secrets.js';
import { authorizeTelegram } from '../telegram/authorize.js';

async function login() {
  const name = validateAccountName(process.argv[2]);
  const { apiId, apiHash } = telegramCredentials(process.env);
  const directory = sessionDirectory(process.env);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name + '.session');
  try {
    await access(path);
    throw new Error(`Сессия ${name} уже существует`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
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
  const prompts = {
    PHONE_CODE: 'Код входа из Telegram: ',
    PASSWORD: 'Пароль двухэтапной аутентификации: ',
    EMAIL_ADDRESS: 'Почта для входа: ',
    EMAIL_CODE: 'Код из письма: ',
  };
  try {
    const phoneNumber = await ask('Номер телефона с кодом страны: ');
    const session = await authorizeTelegram({
      apiId, apiHash, phoneNumber, signal: cancel.signal,
      ask: kind => ask(prompts[kind], kind !== 'EMAIL_ADDRESS'),
    });
    await writeNewSecret(path, session);
    console.info(`Сессия ${name} сохранена. Подключите её через gRPC ConnectSession или перезапустите сервер.`);
  } finally {
    terminal.close();
  }
}

login().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
