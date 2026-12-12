import { createMessageCollector } from '../modules/matches/application/collector.js';
import { createCaptureService } from '../modules/capture/index.ts';
import { listAccountNames } from '../config/index.js';
import { joinAttemptIntervalSeconds, telegramRequestSchedule } from '../config/telegram.js';
import { saveMatches } from '../db/index.js';
import { createMembershipStore } from '../db/memberships.js';
import { createMembershipDetailsStore } from '../modules/sessions/infrastructure/postgres/membership-details.js';
import { createCleanupStore } from '../modules/sessions/infrastructure/postgres/cleanup.js';
import { loadStoredRules, readRuleRevision } from '../modules/rules/infrastructure/postgres/rules.js';
import { createUnreadWaitStore } from '../modules/matches/infrastructure/postgres/unread-waits.js';
import { createTelegramErrorRecorder } from '../modules/sessions/infrastructure/postgres/telegram-errors.js';
import { createSessionKeyLocks } from '../modules/sessions/infrastructure/postgres/session-key-locks.js';
import { createDiscussionStore } from '../modules/matches/infrastructure/postgres/discussion-store.js';
import { createRuleCatalog } from '../modules/rules/infrastructure/postgres/rule-catalog.js';
import { createMatchFeed } from '../modules/matches/infrastructure/postgres/match-feed.js';
import { createMatchViews } from '../modules/matches/infrastructure/postgres/match-views.js';
import { createTargetService } from '../modules/targets/index.ts';
import { createJoinWorker } from '../modules/targets/application/join-worker.js';
import { createCleanupService } from '../modules/sessions/application/cleanup.js';
import { createMembershipService } from '../modules/sessions/memberships.js';
import { createTelegramMonitor } from '../telegram/client.js';
import { createSessionRuntime } from './sessions.js';
import { createMonitoringRefresh } from './monitoring-refresh.js';

export function createServices(pool, { directory, apiId, apiHash, matchRules,
  joinInterval = joinAttemptIntervalSeconds, refreshInterval }) {
  const recordError = createTelegramErrorRecorder(pool);
  const capture = createCaptureService(pool);
  const collector = createMessageCollector({
    capture,
    loadRules: () => loadStoredRules(pool),
    readRevision: () => readRuleRevision(pool),
    fallbackMatchRules: matchRules,
    saveMessage: (message, matches) => saveMatches(pool, message, matches),
  });
  const monitor = createTelegramMonitor({ apiId, apiHash, onMessage: collector.receive, recordError, acquireKey: createSessionKeyLocks(pool),
    shouldRead: collector.hasRules, canReadChat: capture.canRead,
    unreadWaits: createUnreadWaitStore(pool), discussionStore: createDiscussionStore(pool),
    requestSchedule: telegramRequestSchedule, onMembershipChange: identity => memberships.changed(identity) });
  const memberships = createMembershipService({
    monitor, store: createMembershipStore(pool, { onMembershipsChanged: capture.refreshAccount }),
    detailsStore: createMembershipDetailsStore(pool),
    onSynchronized: () => worker.wake(),
  });
  const targets = createTargetService({
    joinAttemptIntervalSeconds: joinInterval,
    onMembershipsChanged: capture.refresh,
    refreshSessionMemberships: memberships.connected,
    pool, monitor, isReadyForAssignment: memberships.isReadyForAssignment,
    listSavedSessions: () => listAccountNames(directory),
  });
  const worker = createJoinWorker({ targets });
  const cleanupStore = createCleanupStore(pool);
  const cleanup = createCleanupService({ monitor, store: cleanupStore, refreshMemberships: memberships.refreshAfterCleanup });
  const { sessions, listSessions, listSessionErrors } = createSessionRuntime(pool, {
    directory, apiId, apiHash, monitor, memberships, cleanup, capture, recordError, worker,
  });
  const handlers = {
    ...sessions,
    listSessions, listSessionErrors,
    ruleCatalog: createRuleCatalog(pool, collector.rulesChanged),
    capture,
    matchFeed: createMatchFeed(pool),
    matchViews: createMatchViews(pool),
    cleanup,
    listSessionMemberships: memberships.list,
    getSessionMembership: memberships.get,
    targets: {
      list: targets.list,
      listSession: targets.listSession,
      add: updateTargets(targets.add),
      async addBatch(request, cancelled) {
        // Even a cancelled fallback can have committed a prefix.
        try { return await targets.addBatch(request, cancelled); }
        finally { worker.wake(); }
      },
      retry: updateTargets(targets.retry),
      remove: updateTargets(targets.remove),
    },
  };
  function updateTargets(operation) {
    return async request => {
      const result = await operation(request);
      worker.wake();
      return result;
    };
  }
  const refresh = createMonitoringRefresh(collector.refreshRules, capture.refresh, refreshInterval);
  return { handlers, cleanupStore, sessions, worker, cleanup, monitor, memberships, refresh };
}
