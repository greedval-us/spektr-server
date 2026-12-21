import { readPositiveInteger } from './integer.ts';
import { telegramConfig, unreadSchedule } from './telegram.js';

export type SupervisionConfig = {
  jitter?: number;
  retryMs: readonly number[]; tickMs: number; probeMs: number; maxFailures: number; staleMs: number; concurrency: number;
};

const defaults: SupervisionConfig = {
  jitter: 0.2,
  retryMs: [5_000, 15_000, 30_000, 60_000, 300_000],
  tickMs: 1_000, probeMs: 60_000, maxFailures: 3,
  staleMs: unreadSchedule.sweepMs * 3, concurrency: telegramConfig.maxConcurrentRestores,
};

export function supervisionConfig(env: NodeJS.ProcessEnv = {}): SupervisionConfig {
  function duration(key: string, value: string) {
    if (!/^[1-9]\d*$/.test(value) || Number(value) > 0x7fffffff) throw Error('Invalid ' + key);
    return Number(value);
  }
  const number = (key: string, fallback: number) => env[key] ? duration(key, env[key]) : fallback;
  const retry = env.SESSION_RETRY_MS;
  return {
    ...defaults,
    concurrency: readPositiveInteger(env, 'SESSION_RESTORE_CONCURRENCY', defaults.concurrency, 128),
    retryMs: retry ? retry.split(',').map(value => duration('SESSION_RETRY_MS', value.trim())) : defaults.retryMs,
    probeMs: number('SESSION_PROBE_MS', defaults.probeMs),
    staleMs: number('SESSION_STALE_MS', defaults.staleMs),
    maxFailures: number('SESSION_PROBE_FAILURES', defaults.maxFailures),
  };
}
