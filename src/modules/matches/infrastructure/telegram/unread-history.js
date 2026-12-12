// @ts-check
/** @import { HistoryOptions, HistoryPage, Scan } from './types.ts' */
/** @import { TelegramConnection, Invoke } from '../../../../telegram/types.ts' */
/** @typedef {Awaited<ReturnType<typeof unreadDialogs>>} Dialogs */
import { utils } from 'teleproto';
import { discussionSchedule, telegramRpc } from '../../../../config/telegram.js';
import { scanDiscussionFeed } from './discussion-feed.js';
import { safeError } from '../../../../telegram/group-errors.js';
import { unreadDialogs } from './unread-dialogs.js';
import { readUnreadPage } from './unread-pages.js';

/** @param {Dialogs} dialogs @param {{discussionOrder:Set<string>, discussionPagesPerSweep:number, readPage:(chat: HistoryPage)=>Promise<HistoryPage[]>, check:()=>void}} options */
async function readInRounds(dialogs, { discussionOrder, discussionPagesPerSweep, readPage, check }) {
  for (const id of discussionOrder) {
    if (!dialogs.discussions.has(id)) discussionOrder.delete(id);
  }
  for (const id of dialogs.discussions.keys()) discussionOrder.add(id);
  const selected = Array.from(discussionOrder).slice(0, discussionPagesPerSweep);
  let pending = [...dialogs.pending, ...selected.map(id => dialogs.discussions.get(id)).filter(chat => chat !== undefined)];
  let discussionPages = discussionPagesPerSweep;
  let failure;
  // A large backlog gets one page per round, as do quieter peers.
  while (pending.length) {
    const next = [];
    for (const chat of pending) {
      if (chat.discussion) {
        if (discussionPages === 0) continue;
        discussionPages--;
      }
      try {
        next.push(...await readPage(chat));
      } catch (error) {
        const classified = safeError(error);
        if (classified.code === 'RESOURCE_EXHAUSTED') throw classified;
        check();
        failure ??= classified;
      }
      if (chat.discussion) {
        const id = utils.getPeerId(chat.entity);
        discussionOrder.delete(id);
        discussionOrder.add(id);
      }
    }
    pending = next;
  }
  if (failure) throw failure;
}

/** @param {TelegramConnection} client @param {() => void | Promise<void>} pause @param {() => void} check @returns {{invoke:Invoke, request:import('./types.ts').MessageReader['request']}} */
function pacedRequests(client, pause, check) {
  /** @template T @param {() => Promise<T>} run */
  async function request(run) {
    check();
    await pause();
    check();
    const result = await (client.withDispatchCheck ? client.withDispatchCheck(check, run) : run());
    check();
    return result;
  }
  return { request, invoke: rpc => request(() => client.invoke(rpc, undefined, telegramRpc)) };
}

/** @param {TelegramConnection} client @param {HistoryOptions} [options] @returns {Scan} */
export function createUnreadHistory(client, { userId, discussionStore, getHintedPosts, rememberRestrictedThread, canReadChat = () => true,
  discussionPagesPerSweep = discussionSchedule.pagesPerSweep } = {}) {
  /** @type {number | undefined} */
  let monitoringStartedAt;
  /** @type {Set<string>} */
  const discussionOrder = new Set();
  return async function scan({ processMessage, isActive, pause }) {
    const start = monitoringStartedAt ??= Math.floor(Date.now() / 1000);
    const stopped = Symbol('stopped');
    function check() {
      if (!isActive()) throw stopped;
    }
    const paused = Symbol('paused');
    /** @param {HistoryPage} chat @returns {Promise<HistoryPage[]>} */
    async function readPage(chat) {
      const chatId = utils.getPeerId(chat.entity);
      /** @type {string | undefined} */
      let linkedGroupId;
      const enabled = () => canReadChat(chatId) && (!linkedGroupId || canReadChat(linkedGroupId));
      function checkPage() {
        check();
        if (!enabled()) throw paused;
      }
      // A user can pause this chat while a history request or receipt waits for its turn.
      const requests = pacedRequests(client, pause, checkPage);
      try {
        checkPage();
        if (!chat.discussion) return await readUnreadPage(chat, { client, ...requests, check: checkPage, processMessage });
        if (!discussionStore) return [];
        const more = await scanDiscussionFeed({ channel: chat.entity, client, ...requests,
          isActive: () => isActive() && enabled(), onLinkedGroup: id => { linkedGroupId = id; },
          processMessage, store: discussionStore, userId: userId ?? '', getHintedPosts,
          monitoringStartedAt: start, rememberRestrictedThread });
        return more ? [chat] : [];
      } catch (error) {
        if (error === paused) return [];
        throw error;
      }
    }

    try {
      const { invoke } = pacedRequests(client, pause, check);
      const dialogs = await unreadDialogs(invoke, Boolean(discussionStore), canReadChat);
      await readInRounds(dialogs, { discussionOrder, discussionPagesPerSweep, readPage, check });
    } catch (error) {
      if (error === stopped) return;
      const classified = safeError(error);
      if (classified.code === 'RESOURCE_EXHAUSTED' || isActive()) throw classified;
    }
  };
}
