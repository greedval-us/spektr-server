import { logEvent } from '../shared/logger.ts';
import { ruleRefreshIntervalMs } from '../config/index.js';

export function createMonitoringRefresh(refreshRules, refreshPolicies, interval = ruleRefreshIntervalMs) {
  let timer;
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
