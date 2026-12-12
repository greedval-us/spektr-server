import { mkdir, readFile, readdir } from 'node:fs/promises';
import { compileRules } from '../rules/index.js';
import { networkDefaults, readPort } from './network.js';
import { joinAttemptIntervalSeconds, telegramConfig } from './telegram.js';

export const ruleRefreshIntervalMs = 30_000;

function interval(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2_147_483_647) {
    throw new Error(`${name} должен быть целым числом от 1 до 2147483647`);
  }
  return Number(raw);
}

export function telegramCredentials(env) {
  const apiId = Number(env.TELEGRAM_API_ID);
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || apiId > 2147483647 ||
      !/^[a-f0-9]{32}$/i.test(env.TELEGRAM_API_HASH ?? '')) {
    throw new Error('Укажите TELEGRAM_API_ID и TELEGRAM_API_HASH из my.telegram.org в .env');
  }
  return { apiId, apiHash: env.TELEGRAM_API_HASH };
}

export function isValidAccountName(name) {
  return typeof name === 'string' && name.length <= telegramConfig.maxAccountNameLength && /^[a-z0-9][a-z0-9_-]*$/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name);
}

export function validateAccountName(name) {
  if (!isValidAccountName(name)) {
    throw new Error(`Имя аккаунта должно содержать 1–${telegramConfig.maxAccountNameLength} символа a–z, 0–9, _ или - и подходить для имени файла`);
  }
  return name;
}

export function sessionDirectory(env) {
  return env.SESSION_DIR || './sessions';
}

export const sessionSuffix = '.session';
export const removingSessionSuffix = '.session.removing';

export async function listAccountNames(directory, state = 'saved') {
  const files = await readdir(directory, { withFileTypes: true });
  const saved = new Set();
  const removing = new Set();
  for (const file of files) {
    if (!file.isFile()) continue;
    const pending = file.name.endsWith(removingSessionSuffix);
    const suffix = pending ? removingSessionSuffix : sessionSuffix;
    if (!file.name.endsWith(suffix)) continue;
    try {
      const accounts = pending ? removing : saved;
      accounts.add(validateAccountName(file.name.slice(0, -suffix.length)));
    } catch {
      console.warn('Пропущен файл сессии с недопустимым именем.');
    }
  }
  if (state === 'removing') return [...removing];
  if (state === 'all') return [...new Set([...saved, ...removing])];
  return [...saved].filter(name => !removing.has(name));
}

export async function loadConfig(env) {
  const joinInterval = interval(env, 'JOIN_ATTEMPT_INTERVAL_SECONDS', joinAttemptIntervalSeconds);
  const refreshInterval = interval(env, 'RULE_REFRESH_INTERVAL_MS', ruleRefreshIntervalMs);
  const port = readPort(env, 'PORT', networkDefaults.httpPort);
  const host = env.HOST || networkDefaults.host;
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
  return { host, port, accounts, directory, matchRules, joinInterval, refreshInterval, ...credentials };
}
