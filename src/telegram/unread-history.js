import { utils } from 'teleproto';
import { discussionSchedule, telegramRpc } from '../config/telegram.js';
import { scanDiscussionFeed } from './discussion-feed.js';
import { safeError } from './group-errors.js';
import { unreadDialogs, readUnreadPage } from './unread-pages.js';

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

export function createUnreadHistory(client, { userId, discussionStore, getHintedPosts, rememberRestrictedThread,
  discussionPagesPerSweep = discussionSchedule.pagesPerSweep } = {}) {
  let monitoringStartedAt;
  const discussionOrder = new Set();
  return async function scan({ processMessage, isActive, pause }) {
    monitoringStartedAt ??= Math.floor(Date.now() / 1000);
    const stopped = Symbol('stopped');
    function check() {
      if (!isActive()) throw stopped;
    }
    async function request(run) {
      check();
      await pause();
      check();
      const result = await run();
      check();
      return result;
    }
    const invoke = rpc => request(() => client.invoke(rpc, undefined, telegramRpc));
    async function readPage(chat) {
      if (!chat.discussion) return readUnreadPage(chat, { client, request, invoke, check, processMessage });
      const more = await scanDiscussionFeed({ channel: chat.entity, client, invoke, request,
        isActive, processMessage, store: discussionStore, userId, getHintedPosts, monitoringStartedAt, rememberRestrictedThread });
      return more ? [chat] : [];
    }

    try {
      const dialogs = await unreadDialogs(invoke, Boolean(discussionStore));
      await readInRounds(dialogs, { discussionOrder, discussionPagesPerSweep, readPage, check });
    } catch (error) {
      if (error === stopped) return;
      const classified = safeError(error);
      if (classified.code === 'RESOURCE_EXHAUSTED' || isActive()) throw classified;
    }
  };
}
