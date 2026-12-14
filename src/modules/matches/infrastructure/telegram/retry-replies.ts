import { Api, utils } from 'teleproto';
import type { HistoryStore, Snapshot } from '../../ports/history.ts';
import type { MessageReader, ProcessMessage } from './types.ts';
import type { Invoke } from '../../../../telegram/types.ts';
import { visitorHistory, previewActive, visitorAccessDenied } from './visitor-history.ts';
import { paused } from './history-access.ts';
import { safeError } from '../../../../telegram/group-errors.js';

type RetryOptions = MessageReader & {
  check?(): void; failed?(chatId: string): void;
  invoke: Invoke; snapshot: Snapshot; store: HistoryStore; account: string; userId: string;
  readable: Map<string, Api.Channel>; canRead(id: string): boolean; processMessage: ProcessMessage;
};

export async function retryReplies(options: RetryOptions) {
  const { store, account, userId, snapshot, readable, canRead, invoke, client, request, processMessage } = options;
  for (const item of await store.deferred.due(userId)) {
    options.check?.();
    const { chatId, messageId } = item;
    const settle = (resolved: boolean | null) => store.deferred.settle(userId, item, resolved);
    try {
      if (!canRead(chatId)) { await settle(null); continue; }
      const member = readable.get(chatId);
      const target = !member && snapshot.visitors.find(row => row.chatId === chatId);
      const visitor = target && await store.eligible(account, userId, target)
        ? (await visitorHistory(invoke, target, snapshot))[0] : undefined;
      const entity = member ?? visitor?.entity;
      if (!entity) { await settle(false); continue; }
      const peer = utils.getInputPeer(entity);
      const allowed = async () => canRead(chatId) && (!visitor || (visitor.expires === undefined || previewActive(visitor.expires)) &&
        !!target && await store.eligible(account, userId, target));
      async function get(id: number) {
        if (!await allowed()) throw paused;
        const [message] = await request(() => client.getMessages(peer, { ids: [id] }));
        if (!await allowed()) throw paused;
        return message instanceof Api.Message && message.id === id && utils.getPeerId(message.peerId) === chatId ? message : undefined;
      }
      const message = await get(messageId);
      const since = visitor?.joinedAt ?? member?.date ?? 0;
      if (!message || message.date < since) { await settle(false); continue; }
      let resolved = true;
      await processMessage(message, undefined, get, visitor ? chatId : undefined, async () => { resolved = false; }, item.edited);
      options.check?.();
      await settle(await allowed() ? resolved : null);
    } catch (error) {
      if (error === paused) await settle(null);
      else if (visitorAccessDenied(error)) await settle(false);
      else {
        options.check?.();
        if (safeError(error).code === 'RESOURCE_EXHAUSTED') throw error;
        await settle(false);
        options.failed?.(chatId);
      }
    }
  }
}
