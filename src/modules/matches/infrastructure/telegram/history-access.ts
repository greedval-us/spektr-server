import { utils } from 'teleproto';
import { telegramRpc } from '../../../../config/telegram.js';
import type { Invoke, RequestPriority, TelegramConnection } from '../../../../telegram/types.ts';
import type { HistoryTask } from './types.ts';
import { previewActive } from './visitor-history.ts';

export function pacedRequests(client: TelegramConnection, pause: () => void | Promise<void>, check: () => void,
  count?: () => void, priority: RequestPriority = 'background') {
  async function request<T>(run: () => Promise<T>) {
    check();
    await pause();
    check();
    count?.();
    const result = await (client.withDispatchCheck ? client.withDispatchCheck(check, run, priority) : run());
    check();
    return result;
  }
  const invoke: Invoke = rpc => request(() => client.invoke(rpc, undefined, telegramRpc));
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
