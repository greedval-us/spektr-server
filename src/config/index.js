import { logEvent } from '../shared/logger.ts';
import { supervisionConfig } from './supervision.ts';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { isValidAccountName } from '../contracts/telegram.js';
import { compileRules } from '../modules/rules/domain/index.js';
import { hasFileError } from './file-errors.ts';
import { networkDefaults, readPort } from './network.js';
import { joinAttemptIntervalSeconds, joinWorkerSchedule, telegramConfig } from './telegram.js';

export const ruleRefreshIntervalMs = 30_000;

/** @param {NodeJS.ProcessEnv} env
 * @param {'JOIN_ATTEMPT_INTERVAL_SECONDS' | 'RULE_REFRESH_INTERVAL_MS' | 'SESSION_SCAN_CONCURRENCY' | 'SHARED_CHAT_RETRY_MS' | 'WORKSPACE_RETENTION_DAYS'} name
 * @param {number} fallback
 * @param {number} [maximum] */
function readPositiveInteger(env, name, fallback, maximum = 2_147_483_647) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > maximum) {
    throw new Error(`${name} должен быть целым числом от 1 до ${maximum}`);
  }
  return Number(raw);
}

/** @param {NodeJS.ProcessEnv} env */
export function telegramCredentials(env) {
  const apiId = Number(env.TELEGRAM_API_ID);
  const apiHash = env.TELEGRAM_API_HASH ?? '';
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || apiId > 2147483647 ||
      !/^[a-f0-9]{32}$/i.test(apiHash)) {
    throw new Error('Укажите TELEGRAM_API_ID и TELEGRAM_API_HASH из my.telegram.org в .env');
  }
  return { apiId, apiHash };
}

export { isValidAccountName };

/** @param {unknown} name */
export function validateAccountName(name) {
  if (!isValidAccountName(name)) {
    throw new Error(`Имя аккаунта должно содержать 1–${telegramConfig.maxAccountNameLength} символа a–z, 0–9, _ или - и подходить для имени файла`);
  }
  return name;
}

/** @param {NodeJS.ProcessEnv} env */
export function sessionDirectory(env) {
  return env.SESSION_DIR || './sessions';
}

export const sessionSuffix = '.session';
export const removingSessionSuffix = '.session.removing';

/** @param {string} directory */
export async function listSessionFiles(directory) {
  const files = await readdir(directory, { withFileTypes: true });
  /** @type {Set<string>} */
  const saved = new Set();
  /** @type {Set<string>} */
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
      logEvent('session.filename.invalid');
    }
  }
  return { saved, removing };
}

/** @param {string} directory @param {'saved' | 'removing' | 'all'} [state] */
export async function listAccountNames(directory, state = 'saved') {
  const { saved, removing } = await listSessionFiles(directory);
  if (state === 'removing') return [...removing];
  if (state === 'all') return [...new Set([...saved, ...removing])];
  return [...saved].filter(name => !removing.has(name));
}

/** @param {NodeJS.ProcessEnv} env */
export async function loadConfig(env) {
  const joinInterval = readPositiveInteger(env, 'JOIN_ATTEMPT_INTERVAL_SECONDS', joinAttemptIntervalSeconds);
  const refreshInterval = readPositiveInteger(env, 'RULE_REFRESH_INTERVAL_MS', ruleRefreshIntervalMs);
  const sessionScanConcurrency = readPositiveInteger(env, 'SESSION_SCAN_CONCURRENCY', telegramConfig.maxConcurrentSessionReads, 128);
  const retentionDays = env.WORKSPACE_RETENTION_DAYS
    ? readPositiveInteger(env, 'WORKSPACE_RETENTION_DAYS', 90, 36500) : 0;
  const sharedChatIds = [...new Set((env.SHARED_CHAT_EXIT_IDS || '').split(',').map(id => id.trim()).filter(Boolean))];
  if (sharedChatIds.some(id => !/^-[1-9][0-9]{0,18}$/.test(id) || BigInt(id) < -(2n ** 63n))) {
    throw new Error('SHARED_CHAT_EXIT_IDS: укажите отрицательные ID чатов через запятую');
  }
  const sharedChatRetryMs = readPositiveInteger(env, 'SHARED_CHAT_RETRY_MS', joinWorkerSchedule.sharedChatRetryMs);
  const port = readPort(env, 'PORT', networkDefaults.httpPort);
  const host = env.HOST || networkDefaults.host;
  let rulesFile = env.RULES_FILE || './config/rules.json';
  let raw;
  try {
    raw = await readFile(rulesFile, 'utf8');
  } catch (error) {
    if (env.RULES_FILE || !hasFileError(error, 'ENOENT')) throw error;
    rulesFile = './config/rules.example.json';
    raw = await readFile(rulesFile, 'utf8');
  }
  /** @type {unknown} */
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
  const credentials = env.TELEGRAM_API_ID || env.TELEGRAM_API_HASH
    ? telegramCredentials(env) : { apiId: undefined, apiHash: undefined };
  return { host, port, accounts, directory, matchRules, joinInterval, refreshInterval,
    sessionScanConcurrency, retentionDays, sharedChatIds, sharedChatRetryMs, supervision: supervisionConfig(env), ...credentials };
}
