import { once } from 'node:events';
import { createMessageCollector } from './collector.js';
import { createCaptureService } from './capture/service.js';
import { listAccountNames, loadConfig, ruleRefreshIntervalMs } from './config/index.js';
import { joinAttemptIntervalSeconds, joinWorkerSchedule, telegramConfig, telegramRequestSchedule } from './config/telegram.js';
import { createPool, migrate, saveMatches } from './db/index.js';
import { createMembershipStore } from './db/memberships.js';
import { createMembershipDetailsStore } from './db/membership-details.js';
import { createCleanupStore } from './db/cleanup.js';
import { listSessionInfo, setSessionParticipation } from './db/participation.js';
import { removeSessionData } from './db/remove-session.js';
import { loadStoredRules } from './db/rules.js';
import { createUnreadWaitStore } from './db/unread-waits.js';
import { createTelegramErrorRecorder } from './db/telegram-errors.js';
import { createSessionErrorReader } from './db/session-errors.js';
import { createSessionKeyLocks } from './db/session-key-locks.js';
import { createDiscussionStore } from './db/discussion-store.js';
import { createRuleCatalog } from './db/rule-catalog.js';
import { createMatchFeed } from './db/match-feed.js';
import { createMatchViews } from './db/match-views.js';
import { createTargetService } from './targets/service.js';
import { grpcConfig } from './grpc/config.js';
import { createClientAccess } from './grpc/client-access.js';
import { startGrpcServer } from './grpc/server.js';
import { createHealthServer } from './http/health.js';
import { createJoinWorker } from './join-worker.js';
import { createSessionService } from './sessions/service.js';
import { createCleanupService } from './sessions/cleanup.js';
import { createMembershipService } from './session-memberships.js';
import { createGuardedLogin } from './telegram/login-guard.js';
import { createTelegramMonitor } from './telegram/client.js';

async function restoreAccounts(accounts, sessions, signal) {
  const remaining = accounts.values();
  async function worker() {
    for (const accountName of remaining) {
      if (signal.aborted) return;
      try {
        await sessions.connect({ accountName });
      } catch (error) {
        if (!signal.aborted) console.warn(`Не удалось подключить ${accountName} (${error.code ?? 'UNAVAILABLE'})`);
      }
    }
  }
  // Bound simultaneous MTProto handshakes while the API already accepts requests.
  await Promise.all(Array.from({ length: Math.min(telegramConfig.maxConcurrentRestores, accounts.length) }, worker));
}

async function main() {
  const { accounts, apiId, apiHash, directory, matchRules, host, port } = await loadConfig(process.env);
  const rpcConfig = await grpcConfig(process.env, directory);
  const pool = createPool(process.env.DATABASE_URL || undefined);
  const recordError = createTelegramErrorRecorder(pool);
  const server = createHealthServer(pool);
  const capture = createCaptureService(pool);
  const collector = createMessageCollector({
    capture,
    loadRules: () => loadStoredRules(pool),
    fallbackMatchRules: matchRules,
    saveMessage: (message, matches) => saveMatches(pool, message, matches),
  });
  const monitor = createTelegramMonitor({ apiId, apiHash, onMessage: collector.receive, recordError, acquireKey: createSessionKeyLocks(pool),
    shouldRead: collector.hasRules, canReadChat: capture.canRead,
    unreadWaits: createUnreadWaitStore(pool), discussionStore: createDiscussionStore(pool),
    requestSchedule: telegramRequestSchedule, onMembershipChange: identity => memberships.changed(identity) });
  const memberships = createMembershipService({
    monitor, store: createMembershipStore(pool), detailsStore: createMembershipDetailsStore(pool),
    onSynchronized: () => worker.wake(),
  });
  const targets = createTargetService({
    joinAttemptIntervalSeconds,
    refreshSessionMemberships: memberships.connected,
    pool, monitor, isReadyForAssignment: memberships.isReadyForAssignment,
    listSavedSessions: () => listAccountNames(directory),
  });
  const worker = createJoinWorker({ targets, dispatchGapMs: joinWorkerSchedule.dispatchGapMs });
  const cleanupStore = createCleanupStore(pool);
  const cleanup = createCleanupService({ monitor, store: cleanupStore, refreshMemberships: memberships.refreshAfterCleanup });
  const sessions = createSessionService({
    withRemovalLock: monitor.withRemovalLock,
    directory, apiId, apiHash, authorize: createGuardedLogin(pool, { directory, recordError }),
    async prepareRemoval(accountName) {
      await monitor.releaseInactive(accountName);
      await cleanup.forget(accountName);
      await memberships.forget(accountName);
    },
    async removeData(accountName, remaining) {
      const result = await removeSessionData(pool, accountName, remaining);
      worker.wake();
      return result;
    },
    async changeParticipation(request) {
      const session = await setSessionParticipation(pool, monitor, request);
      worker.wake();
      return session;
    },
    async connect(account) {
      const connected = await monitor.connect(account);
      memberships.connected(connected);
      worker.wake();
      return connected;
    },
  });
  const handlers = {
    ...sessions,
    listSessionErrors: createSessionErrorReader(pool, {
      listNames: () => listAccountNames(directory, 'all'),
      onlineId: name => monitor.connectedSessions().find(session => session.accountName === name)?.userId,
    }),
    ruleCatalog: createRuleCatalog(pool),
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
      retry: updateTargets(targets.retry),
      remove: updateTargets(targets.remove),
    },
    async listSessions() {
      const names = await listAccountNames(directory, 'all');
      return { sessions: await listSessionInfo(pool, names, monitor.connectedSessions()) };
    },
  };
  function updateTargets(operation) {
    return async request => {
      const result = await operation(request);
      worker.wake();
      return result;
    };
  }
  const shutdown = new AbortController();
  const stopped = once(shutdown.signal, 'abort');
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let rpc;
  let restoring;
  let ruleRefreshTimer;
  let refreshingRules;
  let stage = 'миграции PostgreSQL';
  try {
    await migrate(pool);
    await cleanupStore.recover();
    stage = 'завершение удаления сессий';
    const removals = await sessions.recoverRemovals();
    const restorableAccounts = removals ? await listAccountNames(directory) : accounts;
    stage = 'загрузка правил сбора';
    await Promise.all([collector.refreshRules(), capture.refresh()]);
    ruleRefreshTimer = setInterval(() => {
      refreshingRules ??= Promise.all([collector.refreshRules(), capture.refresh()]).catch(() => {
        console.warn('Не удалось обновить правила сбора. Продолжаем с последним загруженным набором.');
      }).finally(() => {
        refreshingRules = undefined;
      });
    }, ruleRefreshIntervalMs);
    ruleRefreshTimer.unref();
    stage = 'запуск gRPC';
    rpc = await startGrpcServer({ ...rpcConfig, handlers, clientAccess: createClientAccess(pool) });
    stage = 'запуск HTTP';
    server.listen(port, host);
    await once(server, 'listening');
    console.info(`Spektr запущен. HTTP ${port}, gRPC ${rpc.port}. Сохранено сессий: ${restorableAccounts.length}.`);
    restoring = restoreAccounts(restorableAccounts, handlers, shutdown.signal).then(() => {
      if (!shutdown.signal.aborted) worker.start();
    });
    await stopped;
  } catch (error) {
    // External clients can embed connection details in error messages.
    const code = /^[A-Z0-9_]{1,40}$/.test(error.code) ? ` (${error.code})` : '';
    throw new Error(`Ошибка на этапе «${stage}»${code}`);
  } finally {
    stop();
    clearInterval(ruleRefreshTimer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await rpc?.stop();
    await cleanup.stop();
    await worker.stop();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    const stoppedMemberships = memberships.stop();
    try {
      await monitor.stop();
      await restoring;
    } finally {
      await stoppedMemberships;
      await refreshingRules;
      await pool.end();
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
