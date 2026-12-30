import type { SweepReads } from './sweep-reads.ts';
import { utils } from 'teleproto';
import { telegramRpc } from '../../../../config/telegram.js';
import type { Invoke, RequestPriority, TelegramConnection } from '../../../../telegram/types.ts';
import type { HistoryTask } from './types.ts';
import { previewActive } from './visitor-history.ts';

const retryableReads = new Set(['messages.GetHistory', 'messages.GetReplies', 'messages.GetForumTopics',
  'messages.GetFullChat', 'channels.GetParticipant', 'channels.GetFullChannel', 'messages.GetDiscussionMessage']);

type RetryPolicy = {
  reads: SweepReads;
  available(): boolean;
  eligible: (() => Promise<boolean>) | undefined;
};

type DispatchOptions = {
  count(): void;
  elapsed?(ms: number): void;
  priority: RequestPriority;
  signal?: AbortSignal | undefined;
  retry?: RetryPolicy;
};

export function pacedRequests(client: TelegramConnection, pause: () => void | Promise<void>, check: () => void,
  { count, priority, signal, retry, elapsed }: DispatchOptions) {
  async function dispatch<T>(run: () => Promise<T>, attempt = 1) {
    check();
    await pause();
    check();
    if (attempt > 1 && retry?.eligible) {
      if (!await retry.eligible()) throw paused;
      check();
    }
    count();
    const timed = elapsed ? async () => {
      const start = performance.now();
      try { return await run(); }
      finally { elapsed(performance.now() - start); }
    } : run;
    const result = await (client.withDispatchCheck ? client.withDispatchCheck(check, timed, priority, signal) : timed());
    check();
    return result;
  }
  function request<T>(run: () => Promise<T>, method?: string) {
    if (!retry || !method || !retryableReads.has(method)) return dispatch(run);
    return retry.reads.run(method, attempt => dispatch(run, attempt), retry.available);
  }
  const invoke: Invoke = rpc => request(() => client.invoke(rpc, undefined, telegramRpc), rpc.className);
  return { request, invoke };
}

export const paused = Symbol('paused');

// A pause or preview expiry can occur while the request waits in the account queue.
export function pageAccess(chat: HistoryTask, canRead: (id: string) => boolean, check: () => void) {
  const chatId = 'lookup' in chat ? chat.lookup.chatId : utils.getPeerId(chat.entity);
  const visitor = 'lookup' in chat ? chat.lookup : !chat.discussion ? chat.visitor : undefined;
  let linkedGroupId: string | undefined;
  const enabled = () => canRead(chatId) && (!linkedGroupId || canRead(linkedGroupId)) &&
    (!('expires' in chat) || chat.expires === undefined || previewActive(chat.expires));
  return {
    chatId, visitor, enabled,
    onLinkedGroup(id: string) { linkedGroupId = id; },
    checkPage() {
      check();
      if (!enabled()) throw paused;
    },
  };
}
