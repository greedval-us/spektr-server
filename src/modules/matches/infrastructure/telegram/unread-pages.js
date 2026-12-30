// @ts-check
/** @import { Forum, Unread, ReadOptions } from './types.ts' */
import { Api, utils } from 'teleproto';
import { replyIds } from './reply-check.ts';
import { unreadSchedule } from '../../../../config/telegram.js';
import { monitoringStart, timelineTopic } from '../../domain/history-position.ts';
import { maxTelegramMessageId } from '../../domain/message.ts';
import { createRootLoader } from './discussion-page.js';
import { remember } from './discussion-cache.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { SweepMemberships } from './sweep-memberships.ts';
import { unreadTopicPage } from './unread-dialogs.js';
import { acknowledgeHistory } from './unread-receipts.js';
import { probeBoundary } from '../../domain/boundary-probe.ts';
import { CursorGuard } from '../../domain/cursor-guard.ts';
import { paused } from './history-access.ts';

export { unreadDialogs } from './unread-dialogs.js';

/** @param {Unread} chat @param {Api.TypeInputPeer} peer @param {ReadOptions} options */
function historyQueries(chat, peer, { client, request }) {
  const method = chat.topicId == null ? 'messages.GetHistory' : 'messages.GetReplies';
  const topic = chat.topicId == null ? {} : { replyTo: chat.topicId };
  // Telegram's maxId is exclusive. An open timeline has no upper bound.
  const end = chat.top !== undefined && chat.top < maxTelegramMessageId ? { maxId: chat.top + 1 } : {};
  return {
    /** @param {number} since */
    async before(since) {
      const [prior] = await request(() => client.getMessages(peer, { offsetDate: since, limit: 1, ...topic }), method);
      return prior?.peerId && utils.getPeerId(prior.peerId) === utils.getPeerId(peer) &&
        prior.date > 0 && prior.date < since ? prior.id : 0;
    },
    /** @param {number} offsetId */
    async probe(offsetId) {
      const [row] = await request(() => client.getMessages(peer, { ...topic, offsetId, limit: 1 }), method);
      return row;
    },
    page: (bounded = true) => request(() => client.getMessages(peer, {
      reverse: true, minId: chat.cursor, limit: unreadSchedule.pageSize, ...(bounded ? end : {}), ...topic,
    }), method),
  };
}

/** @param {Unread} chat @param {number} start @param {ReturnType<typeof historyQueries>} queries @param {ReadOptions} options */
async function initialize(chat, start, queries, { advance, eligible, check }) {
  if (!advance || (chat.initialSince === undefined && chat.cursor !== 0)) return true;
  const prior = await queries.before(start);
  chat.cursor = chat.top === undefined ? prior : Math.min(chat.top, prior);
  check();
  if (eligible && !await eligible()) return false;
  await advance(chat.topicId ?? timelineTopic, chat.cursor, 0);
  delete chat.initialSince;
  return chat.top === undefined || chat.cursor < chat.top;
}

/** @param {Unread} chat @param {import('./types.ts').GroupPage} batch @param {ReadOptions} options */
async function processPage(chat, { page: messages, peer, start }, { client, request, check, processMessage, defer, eligible }) {
  /** @type {ReturnType<typeof createRootLoader> | undefined} */
  let roots;
  /** @param {number} id */
  const loadRoot = async id => {
    roots ??= createRootLoader({ client, request }, { page: messages, peer, start });
    const root = await roots(id, chat.cursor);
    check();
    if (eligible && !await eligible()) throw paused;
    check();
    return root;
  };
  let processedThrough = chat.cursor;
  let writeError;
  for (const message of messages) {
    check();
    if (message.id <= processedThrough || (chat.top !== undefined && message.id > chat.top)) continue;
    if (message instanceof Api.Message && !chat.entity.noforwards && message.date >= start) {
      try {
        await processMessage(message, undefined, loadRoot, chat.visitor?.chatId, defer && (() => defer(message.id, replyIds(message))));
      } catch (error) {
        if (error === paused) throw error;
        writeError = safeError(error);
        if (writeError.code === 'RESOURCE_EXHAUSTED') throw writeError;
        break;
      }
    }
    processedThrough = message.id;
  }
  return { processedThrough, writeError };
}

/** @param {Unread | Forum} chat @param {ReadOptions} options @returns {Promise<(Unread | Forum)[]>} */
export async function readUnreadPage(chat, options) {
  const { invoke, snapshot, check, eligible, advance } = options;
  const peer = utils.getInputPeer(chat.entity);
  if (chat.joinedAt === undefined) {
    const memberships = options.memberships ?? new SweepMemberships();
    chat.joinedAt = await memberships.since(chat.entity, invoke);
  }
  if (chat.joinedAt == null) {
    options.unavailable?.();
    return [];
  }
  if (chat.topics) return unreadTopicPage(chat, peer, invoke, snapshot, options.stalled);

  const start = Math.max(chat.joinedAt, monitoringStart(snapshot, utils.getPeerId(peer)), chat.initialSince ?? 0);
  const chatId = utils.getPeerId(peer);
  const boundary = () => snapshot?.boundaries?.scope(['history',chatId,chat.topicId ?? 0].join(':'),start,chat.cursor);
  let scope = boundary();
  const guard = new CursorGuard(start, /** @param {Api.Message} m */ m => !!m.peerId && utils.getPeerId(m.peerId) === chatId);
  const readHead = async () => {
    if (!scope || !advance || chat.top === undefined || chat.entity.noforwards) return;
    const reader = options.fresh ?? options;
    const topic = chat.topicId == null ? {} : {replyTo:chat.topicId};
    const rows = await reader.request(() => options.client.getMessages(peer, {
      ...topic, minId:chat.cursor, limit:unreadSchedule.pageSize,
    }), chat.topicId == null ? 'messages.GetHistory' : 'messages.GetReplies');
    check();
    if (eligible && !await eligible()) throw paused;
    const page = [...rows].reverse();
    guard.page(page,0);
    return page.filter(m => m.id > chat.cursor && m.id <= (chat.top ?? 0));
  };
  /** @param {Api.Message[] | undefined} page */
  const sampleHeld = async page => {
    options.stalled?.();
    if (!page?.length) return;
    const result = await processPage(chat,{peer,start,page},options);
    if (result.writeError) throw result.writeError;
  };
  if (scope?.paused) {
    // An empty-page hold records the head we already sampled. A new top
    // still receives a fresh read without advancing across an unknown gap.
    const head = scope.sampledTop === chat.top ? undefined : await readHead();
    await sampleHeld(head);
    if (head && chat.top !== undefined) {
      check();
      await scope.rememberSample(chat.top);
    }
    return [];
  }
  const queries = historyQueries(chat, peer, options);
  if (!await initialize(chat, start, queries, options)) {
    if (chat.cursor === chat.top && (!eligible || await eligible())) await scope?.resolve();
    return [];
  }
  scope = boundary();
  let received = await queries.page();
  if (scope?.retry && chat.top !== undefined && !received.some(m => m.id > chat.cursor && m.id <= (chat.top ?? 0))) {
    check();
    if (eligible && !await eligible()) return [];
    // Retry without Telegram's exclusive end filter. Still validate and clip to the original top below.
    received = await queries.page(false);
  }
  if (eligible && !await eligible()) return [];
  guard.page(received, 0);
  let page = received.filter(m => m.id > chat.cursor && (chat.top === undefined || m.id <= chat.top));
  if (chat.top !== undefined && chat.cursor < chat.top && !page.length) {
    // Both chronological probes just failed. Sampling the same distant
    // head again on the first retry cannot prove a contiguous range.
    if (scope?.retry && scope.sampledTop === chat.top && chat.top - chat.cursor > unreadSchedule.pageSize) {
      options.stalled?.();
      check();
      await scope.defer('empty_page', chat.top);
      return [];
    }
    const head = await readHead();
    // A reverse page can fail even for a single new message. Only commit
    // the alternative read if it proves every ID from the cursor to the top.
    if (!head || head.length !== chat.top - chat.cursor) {
      await sampleHeld(head);
      if (scope) {
        check();
        await scope.defer('empty_page', head ? chat.top : 0);
      }
      return [];
    }
    page = head;
  }
  const result = await processPage(chat, { page, peer, start }, options);
  let cursor = result.processedThrough;
  const full = page.length === unreadSchedule.pageSize;
  // Seek over pre-join history without skipping the second of joining.
  if (chat.top !== undefined && cursor < chat.top && full && page.every(m => m.date < start)) {
    let anchor = await queries.before(start);
    if (anchor < cursor && scope) {
      const probe = await probeBoundary(guard,scope,cursor,chat.top,queries.probe);
      if (!probe.anchor) await scope.defer('stale_page',probe.upper);
      anchor = probe.anchor;
    }
    if (anchor < cursor) {
      await sampleHeld(await readHead());
      return [];
    }
    cursor = Math.min(anchor, chat.top);
  }
  if (cursor > chat.cursor) {
    check();
    if (advance) await advance(chat.topicId ?? timelineTopic, cursor, chat.cursor);
    else await acknowledgeHistory(invoke, peer, chat.topicId, cursor);
  }
  if (result.writeError) throw result.writeError;
  await scope?.resolve();
  const more = chat.top === undefined ? full : cursor < chat.top;
  // Share only an acknowledged, gap-free group page within this sweep.
  // The discussion reader still checks the link, roots, access and its own cursor.
  if (options.sharedPages && advance && !more && !chat.visitor && chat.topicId == null &&
      chat.entity instanceof Api.Channel && chat.entity.megagroup && !chat.entity.noforwards &&
      !chat.entity.left && page.length && page.length === cursor - chat.cursor && page.every(m => m.date >= start)) {
    remember(options.sharedPages, chatId, { after: chat.cursor, page, expires: performance.now() + 30000 }, 32);
  }
  if (!chat.topicId && !chat.visitor && cursor > chat.cursor) {
    options.processedThrough?.(page.findLast(m => m.id === cursor)?.date ?? 0, more);
  }
  if (more && cursor <= chat.cursor) options.stalled?.();
  return cursor > chat.cursor && more ? [{ ...chat, cursor }] : [];
}
