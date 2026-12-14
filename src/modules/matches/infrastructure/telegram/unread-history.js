// @ts-check
/** @import { HistoryOptions, HistoryPage, HistoryTask, Scan } from './types.ts' */
/** @import { TelegramConnection } from '../../../../telegram/types.ts' */
import { visitorHistory, visitorAccessDenied } from './visitor-history.ts';
import { pageAccess, pacedRequests, paused } from './history-access.ts';
import { readInRounds } from './history-rounds.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { discussionSchedule } from '../../../../config/telegram.js';
import { scanDiscussionFeed } from './discussion-feed.js';
import { unreadDialogs } from './unread-dialogs.js';
import { readUnreadPage } from './unread-pages.js';

/** @param {TelegramConnection} client @param {HistoryOptions} [options] @returns {Scan} */
export function createUnreadHistory(client, { account = '', userId = '', health, historyStore, discussionStore,
  getHintedPosts, rememberRestrictedThread, canReadChat = () => true,
  discussionPagesPerSweep = discussionSchedule.pagesPerSweep } = {}) {
  const monitoringStartedAt = Math.floor(Date.now() / 1000);
  /** @type {Set<string>} */
  const discussionOrder = new Set();
  return async function scan({ processMessage, isActive, pause }) {
    const snapshot = await historyStore?.snapshot(account, userId, monitoringStartedAt);
    const start = snapshot?.startedAt ?? monitoringStartedAt;
    const stopped = Symbol('stopped');
    function check() {
      if (!isActive()) throw stopped;
    }
    /** @param {HistoryTask} chat @returns {Promise<HistoryPage[]>} */
    async function readPage(chat) {
      const { chatId, visitor, enabled, checkPage, onLinkedGroup } = pageAccess(chat, canReadChat, check);
      const requests = pacedRequests(client, pause, checkPage);
      try {
        checkPage();
        const eligible = visitor && historyStore ? () => historyStore.eligible(account, userId, visitor) : undefined;
        if (eligible && !await eligible()) return [];
        if ('lookup' in chat) {
          const pages = snapshot ? await visitorHistory(requests.invoke, chat.lookup, snapshot) : [];
          health?.chat(chatId, pages.length ? 'checking' : 'unavailable');
          return pages;
        }
        if (!chat.discussion) {
          let unavailable = false;
          const pages = await readUnreadPage(chat, { client, ...requests, check: checkPage,
            unavailable: () => { unavailable = true; }, processMessage, snapshot, eligible,
            advance: historyStore ? (topic, cursor) => historyStore.advance(userId, chatId, topic, cursor) : undefined });
          checkPage();
          const state = unavailable ? 'unavailable' : chat.entity.noforwards ? 'protected' :
            visitor ? 'visitor' : pages.length ? 'checking' : 'current';
          health?.chat(chatId, state, chat.expires);
          return pages;
        }
        if (!discussionStore) return [];
        const more = await scanDiscussionFeed({ channel: chat.entity, client, ...requests,
          isActive: () => isActive() && enabled(), onLinkedGroup,
          processMessage, store: discussionStore, userId, getHintedPosts, localProgress: Boolean(historyStore),
          monitoringStartedAt: start, rememberRestrictedThread });
        return more ? [chat] : [];
      } catch (error) {
        if (error === paused || visitorAccessDenied(error)) {
          health?.chat(chatId, canReadChat(chatId) ? 'unavailable' : 'paused');
          if (error === paused || visitor) return [];
        } else if (error !== stopped && safeError(error).code !== 'RESOURCE_EXHAUSTED') health?.chat(chatId, 'error');
        throw error;
      }
    }

    try {
      const { invoke } = pacedRequests(client, pause, check);
      const dialogs = await unreadDialogs(invoke, Boolean(discussionStore), canReadChat, snapshot, health);
      await readInRounds(dialogs, { visitors: snapshot?.visitors ?? [], discussionOrder, discussionPagesPerSweep, readPage, check });
    } catch (error) {
      if (error === stopped) return;
      const classified = safeError(error);
      if (classified.code === 'RESOURCE_EXHAUSTED' || isActive()) throw classified;
    }
  };
}
