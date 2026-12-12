import { utils } from 'teleproto';
import { discussionSchedule, telegramRpc } from '../../../../config/telegram.js';
import { scanDiscussionFeed } from './discussion-feed.js';
import { safeError } from '../../../targets/infrastructure/telegram/group-errors.js';
import { unreadDialogs } from './unread-dialogs.js';
import { readUnreadPage } from './unread-pages.js';

async function readInRounds(dialogs, { discussionOrder, discussionPagesPerSweep, readPage, check }) {
  for (const id of discussionOrder) {
    if (!dialogs.discussions.has(id)) discussionOrder.delete(id);
  }
  for (const id of dialogs.discussions.keys()) discussionOrder.add(id);
  const selected = Array.from(discussionOrder).slice(0, discussionPagesPerSweep);
  let pending = [...dialogs.pending, ...selected.map(id => dialogs.discussions.get(id))];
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

function pacedRequests(client, pause, check) {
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

export function createUnreadHistory(client, { userId, discussionStore, getHintedPosts, rememberRestrictedThread, canReadChat = () => true,
  discussionPagesPerSweep = discussionSchedule.pagesPerSweep } = {}) {
  let monitoringStartedAt;
  const discussionOrder = new Set();
  return async function scan({ processMessage, isActive, pause }) {
    monitoringStartedAt ??= Math.floor(Date.now() / 1000);
    const stopped = Symbol('stopped');
    function check() {
      if (!isActive()) throw stopped;
    }
    const paused = Symbol('paused');
    async function readPage(chat) {
      const chatId = utils.getPeerId(chat.entity);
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
        const more = await scanDiscussionFeed({ channel: chat.entity, client, ...requests,
          isActive: () => isActive() && enabled(), onLinkedGroup: id => { linkedGroupId = id; },
          processMessage, store: discussionStore, userId, getHintedPosts, monitoringStartedAt, rememberRestrictedThread });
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
