import { mkdir, readFile, readdir } from 'node:fs/promises';
import { compileRules } from '../rules/index.js';

export function telegramCredentials(env) {
  const apiId = Number(env.TELEGRAM_API_ID);
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || apiId > 2147483647 ||
      !/^[a-f0-9]{32}$/i.test(env.TELEGRAM_API_HASH ?? '')) {
    throw new Error('Укажите TELEGRAM_API_ID и TELEGRAM_API_HASH из my.telegram.org в .env');
  }
  return { apiId, apiHash: env.TELEGRAM_API_HASH };
}

export function validateAccountName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) {
    throw new Error('Имя аккаунта должно содержать 1–64 символа a–z, 0–9, _ или - и подходить для имени файла');
  }
  return name;
}

export function sessionDirectory(env) {
  return env.SESSION_DIR || './sessions';
}

async function listAccountNames(directory) {
  const files = await readdir(directory, { withFileTypes: true });
  const accounts = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.session')) continue;
    try {
      accounts.push(validateAccountName(file.name.slice(0, -'.session'.length)));
    } catch {
      console.warn('Пропущен файл сессии с недопустимым именем.');
    }
  }
  return accounts;
}

export async function loadConfig(env) {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT должен быть целым числом от 1 до 65535');
  }
  let rulesFile = env.RULES_FILE || './config/rules.json';
  let raw;
  try {
    raw = await readFile(rulesFile, 'utf8');
  } catch (error) {
    if (env.RULES_FILE || error.code !== 'ENOENT') throw error;
    rulesFile = './config/rules.example.json';
    raw = await readFile(rulesFile, 'utf8');
  }
  let rules;
  try {
    rules = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`Файл ${rulesFile} должен содержать корректный JSON`);
  }
  const matchRules = compileRules(rules);
  const directory = sessionDirectory(env);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const accounts = await listAccountNames(directory);
  const credentials = env.TELEGRAM_API_ID || env.TELEGRAM_API_HASH ? telegramCredentials(env) : {};
  return { port, accounts, directory, matchRules, ...credentials };
}
