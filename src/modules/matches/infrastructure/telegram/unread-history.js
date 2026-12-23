// @ts-check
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
import { IdleChecks } from '../../domain/idle-checks.ts';
import { scanDiscussionFeed } from './discussion-feed.js';
import { planChecks, unreadDialogs } from './unread-dialogs.js';
import { readUnreadPage } from './unread-pages.js';

/** @param {TelegramConnection} client @param {HistoryOptions} [options] @returns {Scan} */
export function createUnreadHistory(client, { account = '', userId = '', health, historyStore, discussionStore, onWindow,
  idleChecks = new IdleChecks(unreadSchedule.idleIntervalsMs),
  changedDiscussions = new Set(), getHintedPosts, rememberRestrictedThread, canReadChat = () => true,
  commentsEnabled = () => true, discussionPagesPerSweep } = {}) {
  let catchUp = false;
  const progress = health?.discussions ?? new DiscussionProgress();
  const cooldown = new ThreadCooldown();
  const monitoringStartedAt = Math.floor(Date.now() / 1000);
  /** @type {string | null} */
  let lastDiscussionId = null;
  /** @type {string | null} */
  let lastHistoryChat = null;
  return async function scan({ processMessage, isActive, pause, trace = new SweepTrace(), retryPause, signal }) {
    const started = performance.now();
    const pageLimit = discussionPagesPerSweep ?? (catchUp ? discussionSchedule.catchUpPages : discussionSchedule.pagesPerSweep);
    // An interrupted sweep or FloodWait leaves the next pass at the base limit.
    catchUp = false;
    const reads = new SweepReads(trace, retryPause);
    trace.stage = 'snapshot';
    const snapshot = await historyStore?.snapshot(account, userId, monitoringStartedAt);
    const budget = new SweepBudget(cooldown);
    const sweep = { progress, links: new Map(), sampled: new Set() };
    const memberships = new SweepMemberships();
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
      const requests = pacedRequests(client, pause, checkPage, {
        signal, priority: priority.has(chatId) ? 'interactive' :
          chat.discussion && (changedDiscussions.has(chatId) || progress.due(chatId)) ? 'live' : 'background',
        count() {
          budget.request(!!chat.discussion);
          health?.progress();
        },
        retry: { reads, eligible, available: () => budget.available(!!chat.discussion) },
      });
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
          const pages = await readUnreadPage(chat, { client, ...requests, memberships, check: checkPage,
            defer: historyStore?.deferred && ((messageId, ids) => historyStore.deferred.enqueue(userId, { chatId, messageId, ...ids })),
            stalled: () => { stalled = true; },
            processedThrough: (date, more) => health?.timelinePage?.(chatId, date, more),
            unavailable: () => { unavailable = true; }, processMessage, snapshot, eligible,
            advance: historyStore ? (topic, cursor) => historyStore.advance(userId, chatId, topic, cursor) : undefined });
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
        if (changedDiscussions.delete(chatId)) sweep.links.delete(chatId);
        const more = await scanDiscussionFeed({ budget, sweep, recentOnly, channel: chat.entity, client, ...requests,
          isActive: () => isActive() && enabled() && commentsEnabled(chatId), onLinkedGroup,
          onEmptyGroup: id => idleChecks.empty(chatId, id),
          processMessage, store: discussionStore, userId, getHintedPosts, localProgress: Boolean(historyStore),
          monitoringStartedAt: snapshot ? monitoringStart(snapshot, chatId) : monitoringStartedAt, rememberRestrictedThread });
        if (recentOnly) return [];
        health?.comments(chatId, more ? 'lagging' : more === undefined || budget.unavailable.has(chatId) ? 'unavailable' : 'current');
        if (more === false) trace.completed(chatId);
        return more ? [chat] : [];
      } catch (error) {
        if (chat.discussion) health?.comments(chatId, error === paused ? 'paused' : 'error');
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
        signal, count, priority: priority.size ? 'interactive' : 'background',
      });
      trace.stage = 'dialogs';
      const dialogs = await unreadDialogs(invoke, Boolean(discussionStore), canReadChat, snapshot, health, reads);
      indexed = true;
      for (const id of dialogs.discussions.keys()) if (!commentsEnabled(id)) dialogs.discussions.delete(id);
      if (!dialogs.stalled) progress.retain(dialogs.discussions);
      const idle = planChecks(dialogs, idleChecks, new Set([...priority, ...changedDiscussions]), health);
      // Freeze the due revisions before a manual page can enqueue more work.
      const members = new Set([...dialogs.readable.keys()].filter(id => canReadChat(id)));
      const readable = new Set(members);
      for (const visitor of snapshot?.visitors ?? []) {
        if (canReadChat(visitor.chatId)) readable.add(visitor.chatId);
      }
      trace.stage = 'replies';
      const due = snapshot ? await historyStore?.deferred?.due(userId, priority, members, readable) : undefined;
      let replyBacklog = (due?.length ?? 0) >= replyPageSize;
      async function replay() {
        if (!snapshot || !historyStore || !due?.length) return;
        trace.stage = 'replies';
        await retryReplies({ client, snapshot, store: historyStore, account, userId, memberships, due,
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
        pageLimit, priority, changedDiscussions, progress);
      let refreshes = discussionSchedule.recentChannels;
      let nextRefresh = performance.now() + discussionSchedule.recentIntervalMs;
      await readInRounds(dialogs, { priority, replay, after: snapshot?.lastHistoryChat ?? lastHistoryChat,
        nextRecent() {
          if (!refreshes || !sweep.sampled.size || performance.now() < nextRefresh || !budget.available(true)) return;
          nextRefresh = performance.now() + discussionSchedule.recentIntervalMs;
          const id = progress.waiting().find(id => sweep.sampled.has(id) && progress.due(id));
          if (!id) return;
          refreshes--;
          sweep.sampled.delete(id);
          return dialogs.discussions.get(id);
        },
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
      if (rotation.total > rotation.selected.length && !progress.waiting().length && !dialogs.stalled && !replyBacklog &&
          budget.canExpand && performance.now() - started < discussionSchedule.lightSweepMs) {
        catchUp = true;
      }
      health?.recordSweep({ sweepRequests: budget.requests, discussionChannels: rotation.total + idle.idleDiscussions,
        deferredDiscussions: rotation.deferred, ...idle }, replyBacklog || dialogs.stalled);
    } catch (error) {
      // Merge with manual requests received while the index was loading.
      if (!indexed) for (const id of priority) health?.prioritize(id);
      if (error === stopped) return;
      trace.failed(error);
      const classified = safeError(error);
      if (classified.code === 'RESOURCE_EXHAUSTED' || isActive()) throw classified;
    }
  };
}
