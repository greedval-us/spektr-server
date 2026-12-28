// @ts-check
import { boundaryRecovery } from './boundary-recovery.ts';
/** @import { HistoryOptions, HistoryPage, HistoryTask, Scan } from './types.ts' */
/** @import { TelegramConnection } from '../../../../telegram/types.ts' */
import { monitoringStart } from '../../domain/history-position.ts';
import { visitorHistory, visitorAccessDenied } from './visitor-history.ts';
import { pageAccess, pacedRequests, paused } from './history-access.ts';
import { SweepBudget, ThreadCooldown } from '../../domain/sweep-budget.ts';
import { retryReplies } from './retry-replies.ts';
import { SweepMemberships } from './sweep-memberships.ts';
import { SweepReads, SweepTrace } from './sweep-reads.ts';
import { readInRounds } from './history-rounds.ts';
import { DiscussionRotation } from '../../domain/discussion-rotation.ts';
import { DiscussionProgress } from '../../domain/discussion-progress.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { discussionSchedule, replyPageSize, unreadSchedule } from '../../../../config/telegram.js';
import { DiscussionChecks } from './discussion-checks.ts';
import { IdleChecks } from '../../domain/idle-checks.ts';
import { scanDiscussionFeed } from './discussion-feed.js';
import { unreadDialogs } from './unread-dialogs.js';
import { readUnreadPage } from './unread-pages.js';

/** @param {TelegramConnection} client @param {HistoryOptions} [options] @returns {Scan} */
export function createUnreadHistory(client, { account = '', userId = '', health, historyStore, discussionStore, onWindow,
  idleChecks = new IdleChecks(unreadSchedule.idleIntervalsMs),
  changedDiscussions = new Set(), getHintedPosts, rememberRestrictedThread, canReadChat = () => true,
  commentsEnabled = () => true, discussionPagesPerSweep } = {}) {
  const checks = new DiscussionChecks();
  let nextDeadline = Infinity;
  /** @type {number} */
  let nextLimit = discussionSchedule.pagesPerSweep;
  const progress = health?.discussions ?? new DiscussionProgress();
  const cooldown = new ThreadCooldown();
  const monitoringStartedAt = Math.floor(Date.now() / 1000);
  /** @type {string | null} */
  let lastDiscussionId = null;
  /** @type {string | null} */
  let lastHistoryChat = null;
  /** @type {Scan} */
  const scan = async function scan({ processMessage, isActive, pause, trace = new SweepTrace(), retryPause, signal }) {
    const started = performance.now();
    const pressure = health?.rpc?.pressure?.() ?? 'normal';
    const busy = pressure === 'critical' || pressure === 'high';
    const cap = pressure === 'critical' ? discussionSchedule.pagesPerSweep :
      pressure === 'high' ? 20 : pressure === 'elevated' ? 24 : discussionSchedule.catchUpPages;
    const pageLimit = discussionPagesPerSweep ?? Math.min(nextLimit, cap);
    // An interrupted sweep or FloodWait leaves the next pass at the base limit.
    nextLimit = discussionSchedule.pagesPerSweep;
    const reads = new SweepReads(trace, retryPause);
    trace.stage = 'snapshot';
    const snapshot = await historyStore?.snapshot(account, userId, monitoringStartedAt);
    const budget = new SweepBudget(cooldown);
    const sweep = checks.sweep(progress);
    if (busy) budget.limitRecovery();
    const memberships = new SweepMemberships();
    const timed = new Set();
    const priority = health?.takeRequests() ?? new Set();
    if (snapshot) onWindow?.({ startedAt: snapshot.startedAt, ...(snapshot.starts && { starts: snapshot.starts }) });
    const stopped = Symbol('stopped');
    function check() {
      if (!isActive()) throw stopped;
      if (health?.stalled) throw new Error('Sweep stopped progressing');
    }
    /** @param {HistoryTask} chat @param {boolean} [recentOnly] @returns {Promise<HistoryPage[]>} */
    async function readPage(chat, recentOnly = false) {
      const { chatId, visitor, enabled, checkPage, onLinkedGroup } = pageAccess(chat, canReadChat, check);
      trace.stage = chat.discussion ? 'discussion' : visitor ? 'visitor' : 'history';
      const eligible = visitor && historyStore ? () => historyStore.eligible(account, userId, visitor) : undefined;
      /** @param {import('../../../../telegram/types.ts').RequestPriority} purpose */
      const forWork = purpose => pacedRequests(client, pause, checkPage, {
        signal, priority: purpose,
        count() {
          budget.request(!!chat.discussion, recentOnly);
          health?.progress();
        },
        retry: { reads, eligible, available: () => budget.available(!!chat.discussion) },
      });
      const requests = forWork(priority.has(chatId) ? 'interactive' :
        chat.discussion ? recentOnly ? 'fresh' : progress.behind(chatId) ? 'recovery' :
          changedDiscussions.has(chatId) || timed.has(chatId) ? 'fresh' : 'background' :
          'cursor' in chat && chat.top !== undefined && chat.top - chat.cursor <= unreadSchedule.pageSize
            ? 'messages' : 'background');
      let hinted = false;
      try {
        checkPage();
        if (eligible && !await eligible()) return [];
        if ('lookup' in chat) {
          const pages = snapshot ? await visitorHistory(requests.invoke, chat.lookup, snapshot) : [];
          health?.chat(chatId, pages.length ? 'checking' : 'unavailable');
          return pages;
        }
        if (!chat.discussion) {
          let unavailable = false;
          let stalled = false;
          const pages = await readUnreadPage(chat, { client, ...requests, fresh: forWork('messages'), memberships, check: checkPage,
            defer: historyStore?.deferred && ((messageId, ids) => historyStore.deferred.enqueue(userId, { chatId, messageId, ...ids })),
            stalled: () => { stalled = true; },
            processedThrough: (date, more) => health?.timelinePage?.(chatId, date, more),
            unavailable: () => { unavailable = true; }, processMessage, snapshot, eligible,
            advance: historyStore ? (topic, cursor, expected) => historyStore.advance(userId, chatId, topic, cursor, expected) : undefined });
          checkPage();
          if (chat.topics?.idle && !visitor) idleChecks.empty(chatId);
          const state = unavailable ? 'unavailable' : chat.entity.noforwards ? 'protected' :
            stalled ? 'lagging' : visitor ? 'visitor' : pages.length ? 'checking' : 'current';
          health?.chat(chatId, state, chat.expires);
          if (!pages.length && !unavailable && !stalled && !chat.entity.noforwards) trace.completed(chatId);
          return pages;
        }
        if (!discussionStore) return [];
        // Consume before I/O so a newer update arriving during the read survives.
        hinted = changedDiscussions.delete(chatId);
        if (hinted) checks.invalidate(chatId);
        const more = await scanDiscussionFeed({ hinted, forWork, boundaries: snapshot?.boundaries, budget, sweep, recentOnly, channel: chat.entity, client, ...requests,
          isActive: () => isActive() && enabled() && commentsEnabled(chatId), onLinkedGroup,
          onCompleteGroup: (id, count) => checks.complete(chatId, id, count),
          onRecentGroup(count) {
            if (count) idleChecks.changed(chatId);
            checks.refreshed(chatId, count);
          },
          onEmptyGroup: id => idleChecks.empty(chatId, id),
          processMessage, store: discussionStore, userId, getHintedPosts, localProgress: Boolean(historyStore),
          monitoringStartedAt: snapshot ? monitoringStart(snapshot, chatId) : monitoringStartedAt, rememberRestrictedThread });
        if (recentOnly) {
          if (hinted && !sweep.sampled.has(chatId)) changedDiscussions.add(chatId);
          return [];
        }
        checks.visited(chatId, more);
        if (more === undefined) checks.invalidate(chatId);
        health?.comments(chatId, more ? 'lagging' : more === undefined || budget.unavailable.has(chatId) ? 'unavailable' : 'current');
        if (more === false) trace.completed(chatId);
        return more ? [chat] : [];
      } catch (error) {
        if (chat.discussion) {
          if (hinted) changedDiscussions.add(chatId);
          checks.invalidate(chatId);
          health?.comments(chatId, error === paused ? 'paused' : 'error');
        }
        if (error === paused || visitorAccessDenied(error)) {
          health?.chat(chatId, canReadChat(chatId) ? 'unavailable' : 'paused');
          if (error === paused || visitor) return [];
        } else if (error !== stopped && safeError(error).code !== 'RESOURCE_EXHAUSTED') health?.chat(chatId, 'error');
        trace.failed(error, chatId);
        throw error;
      }
    }

    let indexed = false;
    try {
      const count = () => {
        budget.request(false);
        health?.progress();
      };
      const { invoke } = pacedRequests(client, pause, check, {
        signal, count, priority: priority.size ? 'interactive' : 'maintenance',
      });
      trace.stage = 'dialogs';
      const dialogs = await unreadDialogs(invoke, Boolean(discussionStore), canReadChat, snapshot, health, reads);
      indexed = true;
      for (const id of dialogs.discussions.keys()) if (!commentsEnabled(id)) dialogs.discussions.delete(id);
      const recovery = await boundaryRecovery(snapshot, dialogs);
      for (const id of [...recovery.comments, ...checks.due()]) timed.add(id);
      const requested = new Set([...priority, ...changedDiscussions, ...recovery.comments, ...recovery.history]);
      const idle = checks.prepare(dialogs, requested, progress, idleChecks, health);
      // Freeze the due revisions before a manual page can enqueue more work.
      const members = new Set([...dialogs.readable.keys()].filter(id => canReadChat(id)));
      const readable = new Set(members);
      for (const visitor of snapshot?.visitors ?? []) {
        if (canReadChat(visitor.chatId)) readable.add(visitor.chatId);
      }
      trace.stage = 'replies';
      const due = snapshot ? await historyStore?.deferred?.due(userId, priority, members, readable) : undefined;
      let replyBacklog = (due?.length ?? 0) >= replyPageSize;
      /** @param {() => Promise<void>} checkpoint */
      async function replay(checkpoint) {
        if (!snapshot || !historyStore || !due?.length) return;
        trace.stage = 'replies';
        await retryReplies({ checkpoint, client, snapshot, store: historyStore, account, userId, memberships, due,
          requestsFor: (guard, id) => pacedRequests(client, pause, guard, {
            signal, count, priority: priority.has(id) ? 'interactive' : 'retry',
          }),
          readable: dialogs.readable, canRead: canReadChat, processMessage, check,
          failed(id, transient) {
            if (transient) replyBacklog = true;
            health?.chat(id, 'error');
          } });
      }
      const rotation = new DiscussionRotation(dialogs.discussions.keys(), snapshot ? snapshot.lastDiscussionId : lastDiscussionId,
        pageLimit, priority, changedDiscussions, progress, busy ? 4 : undefined, [...timed]);
      await readInRounds(dialogs, { priority, retries: recovery.history, replay, after: snapshot?.lastHistoryChat ?? lastHistoryChat,
        ...(historyStore && { nextRecent: checks.refreshes(sweep, budget, changedDiscussions,
          [...priority, ...rotation.urgent, ...rotation.recent]) }),
        availableHistory: () => budget.available(false),
        saveHistory: async id => {
          await historyStore?.saveHistoryPosition?.(userId, id);
          lastHistoryChat = id;
        },
        available(chat) {
          if (chat.discussion && budget.postponed(pageAccess(chat, canReadChat, check).chatId)) return false;
          if (budget.available(!!chat.discussion)) return true;
          if (!chat.discussion) health?.chat(pageAccess(chat, canReadChat, check).chatId, 'lagging');
          return false;
        },
        visitors: snapshot?.visitors ?? [], rotation, readPage, check,
        async savePosition(id) {
          check();
          if (historyStore) await historyStore.saveDiscussionPosition(userId, id);
          else lastDiscussionId = id;
        } });
      const retryDelay = await historyStore?.deferred?.nextDelay?.(userId, readable);
      nextDeadline = Math.min(checks.delay() ?? Infinity, Math.max(60000, snapshot?.boundaries?.nextDelay?.() ?? Infinity),
        retryDelay ?? Infinity);
      health?.recordSweep({ sweepRequests: budget.requests, discussionChannels: rotation.total + idle.idleDiscussions,
        deferredDiscussions: rotation.deferred, ...idle }, replyBacklog || dialogs.stalled);
      if (rotation.total > rotation.selected.length && !dialogs.stalled && !replyBacklog) {
        nextLimit = budget.nextLimit(rotation.selected.length, performance.now() - started, checks.delay() === 0);
      }
    } catch (error) {
      // Merge with manual requests received while the index was loading.
      if (!indexed) for (const id of priority) health?.prioritize(id);
      if (error === stopped) return;
      trace.failed(error);
      const classified = safeError(error);
      if (classified.code === 'RESOURCE_EXHAUSTED' || isActive()) throw classified;
    }
  };
  return Object.assign(scan, { nextDelay: () => nextDeadline });
}
