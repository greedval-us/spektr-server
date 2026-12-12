import { logEvent } from '../shared/logger.ts';
import { ruleRefreshIntervalMs } from '../config/index.js';

/** @param {() => Promise<unknown>} refreshRules @param {() => Promise<unknown>} refreshPolicies @param {number} [interval] */
export function createMonitoringRefresh(refreshRules, refreshPolicies, interval = ruleRefreshIntervalMs) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let pending;

  async function reload() {
    const results = await Promise.allSettled([refreshRules(), refreshPolicies()]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  return {
    async start() {
      await reload();
      timer = setInterval(() => {
        pending ??= reload().catch(() => {
          logEvent('monitoring.refresh.failed');
        }).finally(() => { pending = undefined; });
      }, interval);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
