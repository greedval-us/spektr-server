import { AccessRegistry } from '../modules/monitoring/access-registry.ts';
import { Conversation } from '../modules/matches/application/conversation.ts';
import { conversationOrigin } from '../modules/matches/infrastructure/postgres/conversation-origin.ts';
import { ConversationHistory } from '../modules/matches/infrastructure/telegram/conversation-history.ts';
import { Activity } from '../modules/workspace/activity.ts';
import { RuleTester } from '../modules/workspace/preview.ts';
import { DictionaryCatalog } from '../modules/dictionary/catalog.ts';
import { dictionaries } from '../config/dictionary.ts';
import { Reviews } from '../modules/workspace/reviews.ts';
import { SourceModes, createMonitoring } from '../modules/monitoring/service.ts';
import { PostgresSources } from '../modules/monitoring/postgres.ts';
import { createMessageCollector } from '../modules/matches/application/collector.js';
import { CollectionPressure, WriteLoad } from '../modules/matches/application/write-load.ts';
import { DeliveryResources } from '../modules/matches/infrastructure/delivery-resources.ts';
import { capturePressure, deferredPressure, deferredBatch } from '../config/database.js';
import { createHistoryStore } from '../modules/matches/infrastructure/postgres/history-store.ts';
import { DeferredReplies } from '../modules/matches/infrastructure/postgres/deferred-replies.ts';
import { RecoverableReplies } from '../modules/matches/application/recoverable-replies.ts';
import { createCaptureService } from '../modules/capture/index.ts';
import { listAccountNames } from '../config/index.js';
import { joinAttemptIntervalSeconds, telegramRequestSchedule } from '../config/telegram.js';
import { createMatchWriter } from '../modules/matches/infrastructure/postgres/messages.js';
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
import { replacementLoad } from '../modules/targets/domain/assignment-plan.ts';
import { createJoinWorker } from '../modules/targets/application/join-worker.js';
import { createCleanupService } from '../modules/sessions/application/cleanup.js';
import { createMembershipService } from '../modules/sessions/memberships.js';
import { createTelegramMonitor } from '../telegram/client.js';
import { createTargetHandlers } from './target-handlers.ts';
import { createSessionRuntime } from './sessions.js';
import { createMonitoringRefresh } from './monitoring-refresh.js';
import { supervisionConfig } from '../config/supervision.ts';
import { SessionSupervisor } from '../modules/sessions/application/session-supervisor.ts';
import { sessionStatus } from './session-status.ts';

/** @typedef {Awaited<ReturnType<typeof import('../config/index.js').loadConfig>>} ServerConfig */

/** @param {import('pg').Pool} pool
 * @param {Pick<ServerConfig, 'directory' | 'apiId' | 'apiHash' | 'matchRules' | 'joinInterval' | 'refreshInterval'> &
 * Partial<Pick<ServerConfig, 'sessionScanConcurrency' | 'sharedChatIds' | 'sharedChatRetryMs' | 'supervision'>>} config
 * @param {import('../modules/matches/ports/edit-journal.ts').EditJournal} [journal] */
export function createServices(pool, { directory, apiId, apiHash, matchRules,
  joinInterval = joinAttemptIntervalSeconds, refreshInterval, sessionScanConcurrency, sharedChatIds = [], sharedChatRetryMs,
  supervision = supervisionConfig() }, journal) {
  const supervisor = new SessionSupervisor(supervision);
  const recordError = createTelegramErrorRecorder(pool, (accountName, userId) => memberships.changed({ accountName, userId }));
  const sources = new PostgresSources(pool);
  const modes = new SourceModes(sources);
  const capture = createCaptureService(pool);
  const captures = new WriteLoad(capturePressure);
  const replies = new WriteLoad(deferredPressure);
  const pressure = new CollectionPressure(captures, replies, new DeliveryResources(() => ({
    databaseWaiting: pool.waitingCount, writesBusy: captures.busy || replies.busy,
  })));
  const storedReplies = new DeferredReplies(pool, replies);
  const deferred = journal ? new RecoverableReplies(storedReplies, journal, deferredBatch.rows) : storedReplies;
  const collector = createMessageCollector({
    capture,
    loadRules: () => loadStoredRules(pool),
    readRevision: () => readRuleRevision(pool),
    fallbackMatchRules: matchRules,
    saveMessage: createMatchWriter(pool, captures),
    processed: (message, matched) => monitor.healthFor(message.account, message.details?.sessionUserId)?.processed(matched),
  });
  const monitor = createTelegramMonitor({
    apiId, apiHash, onMessage: async message => { if (modes.allows(message)) await collector.receive(message); }, recordError, acquireKey: createSessionKeyLocks(pool),
    supervision, onRevoked: supervisor.revoked, shouldRead: collector.hasRules, canReadChat: (name, user, chat) =>
      modes.mode(name, user, chat) !== 'off' && capture.canRead(name, user, chat),
    commentsEnabled: (name, user, chat) => modes.mode(name, user, chat) !== 'messages',
    pressure, unreadWaits: createUnreadWaitStore(pool), discussionStore: createDiscussionStore(pool), historyStore: createHistoryStore(pool, deferred),
    requestSchedule: telegramRequestSchedule, onMembershipChange: identity => memberships.changed(identity),
  });
  const memberships = createMembershipService({
    monitor, store: createMembershipStore(pool, { onMembershipsChanged: capture.refreshAccount }),
    detailsStore: createMembershipDetailsStore(pool),
    onSynchronized: () => worker.wake(),
  });
  const targets = createTargetService({
    planning: {
      workload: (name, id) => monitor.healthFor(name, id)?.workload(),
      publish: (name, id, allocation) => monitor.healthFor(name, id)?.allocation(allocation),
    },
    joinAttemptIntervalSeconds: joinInterval,
    sharedChatIds, sharedChatRetryMs,
    onMembershipsChanged: capture.refresh,
    refreshSessionMemberships: memberships.connected,
    pool, monitor, isReadyForAssignment: memberships.isReadyForAssignment,
    assignmentProbes: memberships.assignmentProbes,
    listSavedSessions: () => listAccountNames(directory),
  });
  const worker = createJoinWorker({ targets });
  const cleanupStore = createCleanupStore(pool);
  const cleanup = createCleanupService({ monitor, store: cleanupStore, refreshMemberships: memberships.refreshAfterCleanup });
  const { sessions, listSessions, listSessionErrors } = createSessionRuntime(pool, {
    directory, apiId, apiHash, sessionScanConcurrency, monitor, supervisor, memberships, cleanup, capture, recordError, worker,
  });
  const status = sessionStatus({ supervisor, monitor, hasRules: collector.hasRules, membershipState: memberships.status });
  const handlers = {
    ...sessions,
    reviews: new Reviews(pool),
    ruleTester: new RuleTester(pool, collector.preview),
    dictionary: new DictionaryCatalog(pool, dictionaries),
    activity: new Activity(pool),
    monitoring: createMonitoring(sources, modes, monitor, collector.hasRules, async () => {
      const stored = await readRuleRevision(pool);
      const active = collector.activeRevision();
      return { rulesRevision: stored ?? '', activeRevision: active ?? '', rulesStale: stored !== active };
    }, pressure, new AccessRegistry(pool, monitor.connectedSessions, memberships.changed,
      ({accountName, userId}) => replacementLoad(monitor.healthFor(accountName, userId)?.workload()))),
    async listSessions() {
      const page = await listSessions();
      return { sessions: status.page(page.sessions) };
    },
    listSessionErrors,
    ruleCatalog: createRuleCatalog(pool, collector.rulesChanged),
    capture,
    conversation: new Conversation(conversationOrigin(pool), new ConversationHistory(monitor.conversationClient)),
    matchFeed: createMatchFeed(pool),
    matchViews: createMatchViews(pool),
    cleanup,
    /** @param {Parameters<typeof memberships.list>[0]} request */
    async listSessionMemberships(request) {
      const page = await memberships.list(request);
      return { ...page, memberships: page.memberships.map(chat => ({ ...chat,
        readingState: chat.paused ? 'paused' : page.snapshotUserId
          ? status.reading(request.accountName, chat.chatId, page.snapshotUserId) : 'offline' })) };
    },
    getSessionMembership: memberships.get,
    targets: createTargetHandlers(targets, worker.wake, status.target),
  };
  const refresh = createMonitoringRefresh(collector.refreshRules,
    () => Promise.all([capture.refresh(), modes.refresh(), handlers.dictionary.read()]), refreshInterval);
  return { handlers, cleanupStore, sessions, worker, cleanup, monitor, memberships, refresh, supervisor };
}
