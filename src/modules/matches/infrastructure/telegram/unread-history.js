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
import { DiscussionForecast } from '../../domain/discussion-forecast.ts';
import { DiscussionDeadlines } from '../../domain/discussion-deadlines.ts';
import { sampleThread } from './discussion-thread-head.ts';
import { MemberHeads } from './discussion-member-heads.ts';
import { logEvent } from '../../../../shared/logger.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { discussionSchedule, replyPageSize, unreadSchedule } from '../../../../config/telegram.js';
import { DiscussionChecks } from './discussion-checks.ts';
import { IdleChecks } from '../../domain/idle-checks.ts';
import { scanDiscussionFeed } from './discussion-feed.js';
import { unreadDialogs } from './unread-dialogs.js';
import { readUnreadPage } from './unread-pages.js';

/** @param {TelegramConnection} client @param {HistoryOptions} [options] @returns {Scan} */
export function createUnreadHistory(client, { account = '', userId = '', health, historyStore, discussionStore, onWindow, localResources,
  idleChecks = new IdleChecks(unreadSchedule.idleIntervalsMs),
  changedDiscussions = new Set(), observeDialogs, getHintedPosts, rememberRestrictedThread, canReadChat = () => true,
  commentsEnabled = () => true, discussionPagesPerSweep } = {}) {
  const checks = new DiscussionChecks();
  const forecast = new DiscussionForecast();
  const deadlines = new DiscussionDeadlines();
  const memberHeads = new MemberHeads();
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
    const ordinaryLimit = Math.min(nextLimit, cap);
    // An interrupted sweep or FloodWait leaves the next pass at the base limit.
    nextLimit = discussionSchedule.pagesPerSweep;
    const reads = new SweepReads(trace, retryPause);
    trace.stage = 'snapshot';
    const snapshot = await historyStore?.snapshot(account, userId, monitoringStartedAt);
    try { await forecast.load(discussionStore, userId); }
    catch { logEvent('telegram.discussion.hints.load'); }
    // Broaden the first round instead of draining long histories. All calls
    // still share the same 96-request budget, dispatcher and Telegram waits.
    const restarting = forecast.restarting && health?.rpc?.admission?.()?.slowing === false &&
      (localResources?.snapshot().cpuPercent ?? 0) <= 60;
    const pageLimit = discussionPagesPerSweep ?? (restarting ? discussionSchedule.restartPages : ordinaryLimit);
    const budget = new SweepBudget(cooldown);
    const sweep = checks.sweep(progress);
    if (busy) budget.limitRecovery();
    const memberships = new SweepMemberships();
    let historyPages = 0;
    let historyLimit = Infinity;
    const timed = new Set();
    const discover = new Set();
    const threadOnly = new Set();
    let wake = Infinity;
    /** @type {Map<string, number>} */
    let tops = new Map();
    /** @type {ReadonlyMap<string, unknown> | undefined} */
    let heads;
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
      let rpcMs = 0;
      trace.stage = chat.discussion ? 'discussion' : visitor ? 'visitor' : 'history';
      const eligible = visitor && historyStore ? () => historyStore.eligible(account, userId, visitor) : undefined;
      /** @param {import('../../../../telegram/types.ts').RequestPriority} purpose */
      const forWork = purpose => pacedRequests(client, pause, checkPage, {
        signal, priority: purpose,
        elapsed(ms) { rpcMs += ms; },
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
          historyPages++;
          let unavailable = false;
          let stalled = false;
          const pages = await readUnreadPage(chat, { client, ...requests, fresh: forWork('messages'), memberships, check: checkPage,
            sharedPages: sweep.sharedPages,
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
        if (!recentOnly) checks.started(chatId);
        // Consume before I/O so a newer update arriving during the read survives.
        hinted = changedDiscussions.delete(chatId);
        if (hinted) checks.invalidate(chatId);
        const before = budget.requests;
        const checkingAt = performance.now();
        const checkedFrom = Date.now();
        let topId = 0;
        let sampled = false;
        const roots = new Map();
        const delivered = new Set();
        const freshSince = Math.max(monitoringStartedAt, Math.floor(Date.now() / 1000) - 300);
        let complete = false;
        /** @type {{ groupId: string; cursor: number } | undefined} */
        let checkpoint;
        const route = !priority.has(chatId) && historyStore && discussionStore.loadHints
          ? forecast.route(chatId, tops.get(chatId)) : undefined;
        /** @type {import('./types.ts').DiscussionOptions} */
        const options = { hinted, forWork, boundaries: snapshot?.boundaries, budget, sweep, recentOnly, channel: chat.entity, client, ...requests,
          isActive: () => isActive() && enabled() && commentsEnabled(chatId), onLinkedGroup,
          route: route && canReadChat(route.groupId) ? route : undefined,
          discoveryPost: !route && discover.has(chatId) ? tops.get(chatId) : undefined,
          onRouteMiss: () => forecast.discard(chatId,tops.get(chatId)),
          onCacheHit: () => health?.rpc.cacheHit(),
          onSampled(groupId, cursor, head) {
            sampled = true;
            topId = head;
            checkpoint = { groupId, cursor };
          },
          onCompleteGroup(id, count) {
            complete = true;
            // Old pages after downtime are not evidence of a current burst.
            checks.complete(chatId, id, forecast.restarting ? delivered.size : count);
          },
          onCheckpoint(groupId, cursor) {
            checkpoint = { groupId, cursor };
            if (complete) topId = Math.max(topId, cursor);
          },
          onVerified(origin, id, date) {
            if (date >= freshSince) delivered.add(id);
            const rootId = Number(origin.rootId);
            roots.set(rootId, { rootId, postId: Number(origin.postId), postDate: origin.postDate });
          },
          onRecentGroup(count) {
            if (count) idleChecks.changed(chatId);
            checks.refreshed(chatId, forecast.restarting ? delivered.size : count);
          },
          onEmptyGroup: id => idleChecks.empty(chatId, id),
          processMessage, store: discussionStore, userId, getHintedPosts, localResources, localProgress: Boolean(historyStore),
          monitoringStartedAt: snapshot ? monitoringStart(snapshot, chatId) : monitoringStartedAt, rememberRestrictedThread };
        if (!hinted && !recentOnly && options.route && threadOnly.has(chatId)) {
          if (!budget.thread()) return [];
          const postId = options.route.postId;
          const thread = await sampleThread(options, deadlines.after(chatId,options.route.groupId,postId), monitoringStartedAt);
          if (thread === null) {
            forecast.discard(chatId,postId);
            checks.invalidate(chatId);
            health?.comments(chatId,'unavailable');
            return [];
          }
          if (thread) {
            deadlines.observe(chatId,checkedFrom,options.route.groupId,postId,thread.topId,false);
            health?.discussionCheck?.(chatId,budget.requests-before,false);
            health?.comments(chatId,'lagging');
            return [];
          }
          forecast.discard(chatId,postId);
          options.route = undefined;
        }
        const more = await scanDiscussionFeed(options);
        const rpcCount = budget.requests - before;
        const fresh = complete || sampled;
        health?.discussionCheck?.(chatId, rpcCount, fresh);
        if (checkpoint && fresh) {
          deadlines.observe(chatId, checkedFrom, checkpoint.groupId, tops.get(chatId) ?? 0, topId, true);
          const checkedAt = Date.now();
          const target = forecast.target(chatId, checkpoint.groupId);
          const deadline = checks.deadline(chatId, target ?? (route && !heads?.has(chatId) &&
            health?.rpc?.admission?.()?.slowing === false ? discussionSchedule.restartProbeMs : undefined));
          forecast.record({ channelId: chatId, ...checkpoint, checkedAt, nextAt: deadline ?? checkedAt + 30000,
            ...(topId && { topId }), durationMs: Math.round(performance.now() - checkingAt), rpcMs: Math.round(rpcMs),
            comments: delivered.size, requests: rpcCount, roots: [...roots.values()].slice(-32) });
        }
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
      const indexedAt = performance.now();
      if (!dialogs.stalled) tops = dialogs.discussionTops;
      heads = dialogs.discussionHeads;
      indexed = true;
      for (const id of dialogs.discussions.keys()) if (!commentsEnabled(id)) dialogs.discussions.delete(id);
      health?.discussionIndex?.(dialogs.discussions, dialogs.discussionHeads, dialogs.stalled);
      observeDialogs?.(dialogs);
      const recovery = await boundaryRecovery(snapshot, dialogs);
      const requested = new Set([...priority, ...changedDiscussions, ...recovery.comments, ...recovery.history]);
      if (!dialogs.stalled) deadlines.retain(dialogs.discussions);
      const eligibleHeads = historyStore && discussionStore?.loadHints && !dialogs.stalled && discussionPagesPerSweep === undefined &&
        health?.rpc?.admission?.()?.slowing === false && (localResources?.snapshot().cpuPercent ?? 0) <= 60 ?
        [...dialogs.discussions.keys()].filter(id => {
          const route = forecast.route(id,tops.get(id));
          if (heads?.has(id) || priority.has(id) || recovery.comments.has(id) || !dialogs.readable.has(id)) return false;
          if (route) return !dialogs.readable.has(route.groupId) && !dialogs.tops.has(route.groupId) && canReadChat(route.groupId);
          if (!forecast.discovery || !forecast.mayLookup(id,tops.get(id))) return false;
          discover.add(id);
          return true;
        }) : [];
      const fast = eligibleHeads.length > 0;
      const starting = new Map(dialogs.discussions);
      const multiple = forecast.multiple(starting.keys());
      const polls = !dialogs.stalled && historyStore && discussionStore?.loadHints && discussionPagesPerSweep === undefined
        ? deadlines.polls(starting, multiple) : undefined;
      const idle = checks.prepare(dialogs, requested, progress, idleChecks, health);
      if ((fast || restarting) && dialogs.discussions.size) {
        // Serve a full ordinary round before yielding to the next sweep.
        // The saved position resumes from the first unserved chat.
        historyLimit = fast ? 8 : discussionSchedule.pagesPerSweep;
        budget.prioritizeFirstPass();
      }
      for (const id of [...recovery.comments, ...forecast.order(dialogs.discussions.keys(), checks.due())]) timed.add(id);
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
      /** @type {import('./types.ts').DiscussionDialog[]} */
      const early = [];
      let deferred = 0;
      if (fast) {
        const plan = deadlines.plan(eligibleHeads,sweep.probes ?? new Map(),changedDiscussions,forecast.discovery,multiple);
        for (const id of eligibleHeads) dialogs.discussions.delete(id);
        wake = plan.wake;
        deferred = plan.deferred;
        for (const {id,thread} of plan.selected) {
          const chat = starting.get(id);
          if (!chat) continue;
          timed.add(id);
          if (thread) threadOnly.add(id);
          early.push(chat);
        }
      }
      // With reply counters and no early reads, leave room for the recent
      // channels alongside the first recovery round, within the same RPC cap.
      const withRecent = restarting && !fast && heads?.size && discussionPagesPerSweep === undefined;
      const limit = withRecent ? Math.min(discussionSchedule.catchUpPages, pageLimit + discussionSchedule.recentChannels) : pageLimit;
      const rotation = new DiscussionRotation(dialogs.discussions.keys(), snapshot ? snapshot.lastDiscussionId : lastDiscussionId,
        limit, priority, changedDiscussions, progress, restarting ? 1 : busy ? 4 : undefined, [...timed]);
      const nextRecent = historyStore && !fast ? checks.refreshes(sweep, budget, changedDiscussions,
        [...priority, ...rotation.urgent, ...rotation.recent], rotation.selected) : undefined;
      await readInRounds(dialogs, { priority, retries: recovery.history, replay, after: snapshot?.lastHistoryChat ?? lastHistoryChat,
        early, drain: deadlines.drain,
        nextRecent() {
          if (polls && budget.canRefresh) {
            const id = polls.take();
            if (id && !budget.postponed(id)) {
              sweep.sampled.delete(id);
              return starting.get(id);
            }
          }
          return nextRecent?.();
        },
        availableHistory: () => historyPages < historyLimit && budget.available(false),
        saveHistory: async id => {
          await historyStore?.saveHistoryPosition?.(userId, id);
          lastHistoryChat = id;
        },
        available(chat) {
          if (chat.discussion && budget.postponed(pageAccess(chat, canReadChat, check).chatId)) return false;
          if (budget.available(!!chat.discussion) && (chat.discussion || historyPages < historyLimit ||
              priority.has(pageAccess(chat, canReadChat, check).chatId))) return true;
          if (!chat.discussion) health?.chat(pageAccess(chat, canReadChat, check).chatId, 'lagging');
          return false;
        },
        visitors: snapshot?.visitors ?? [], rotation, readPage, check,
        async savePosition(id) {
          check();
          if (historyStore) await historyStore.saveDiscussionPosition(userId, id);
          else lastDiscussionId = id;
        } });
      if (historyStore && performance.now() - indexedAt >= 60000 && budget.available(true) &&
          health?.rpc?.admission?.()?.slowing === false) {
        try {
          const changed = await memberHeads.changed(dialogs, sweep,
            (id, group) => commentsEnabled(id) && canReadChat(id) && canReadChat(group),
            valid => pacedRequests(client, pause, () => { check(); if (!valid()) throw paused; }, {
              signal, priority: 'fresh', count() { budget.request(true); health.progress(); },
            }).invoke);
          for (const id of changed) changedDiscussions.add(id);
          if (changed.length) wake = 0;
        } catch (error) {
          if (error !== paused) throw error;
        }
      }
      const retryDelay = await historyStore?.deferred?.nextDelay?.(userId, readable);
      nextDeadline = Math.min(wake, checks.delay() ?? Infinity, Math.max(60000, snapshot?.boundaries?.nextDelay?.() ?? Infinity),
        retryDelay ?? Infinity);
      health?.recordSweep({ sweepRequests: budget.requests, discussionChannels: starting.size,
        deferredDiscussions: rotation.deferred + threadOnly.size + deferred, ...idle }, replyBacklog || dialogs.stalled);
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
    } finally {
      // A failed advisory write must never replace a FloodWait or a scan error.
      try { await forecast.flush(discussionStore, userId); }
      catch { logEvent('telegram.discussion.hints.save'); }
    }
  };
  return Object.assign(scan, { nextDelay: () => nextDeadline });
}
