import type { Api } from 'teleproto';
import type { HistoryStore, PendingReply, Snapshot } from '../../ports/history.ts';
import type { MessageReader, ProcessMessage } from './types.ts';
import type { Invoke } from '../../../../telegram/types.ts';
import { visitorHistory, previewActive, visitorAccessDenied } from './visitor-history.ts';
import { paused } from './history-access.ts';
import { ReplyBatches } from './reply-batches.ts';
import { SweepMemberships } from './sweep-memberships.ts';
import { safeError } from '../../../../telegram/group-errors.js';

type RetryOptions = Pick<MessageReader, 'client'> & {
  memberships?: SweepMemberships;
  due?: PendingReply[];
  check?(): void; failed?(chatId: string): void;
  requestsFor(check: () => void, chatId: string): { invoke: Invoke; request: MessageReader['request'] };
  snapshot: Snapshot; store: HistoryStore; account: string; userId: string;
  readable: Map<string, Api.Channel | Api.Chat>; canRead(id: string): boolean; processMessage: ProcessMessage;
};

export async function retryReplies(options: RetryOptions) {
  const { store, account, userId, snapshot, readable, canRead, processMessage } = options;
  const due = options.due ?? await store.deferred.due(userId);
  const batches = new ReplyBatches(options.client, due);
  const memberships = options.memberships ?? new SweepMemberships();
  for (const item of due) {
    options.check?.();
    const { chatId, messageId } = item;
    const settle = (resolved: boolean | null) => store.deferred.settle(userId, item, resolved);
    try {
      let expires: number | undefined;
      const guard = () => {
        options.check?.();
        if (!canRead(chatId) || (expires !== undefined && !previewActive(expires))) throw paused;
      };
      guard();
      const { invoke, request } = options.requestsFor(guard, chatId);
      const member = readable.get(chatId);
      const target = !member && snapshot.visitors.find(row => row.chatId === chatId);
      const visitor = target && await store.eligible(account, userId, target)
        ? (await visitorHistory(invoke, target, snapshot))[0] : undefined;
      const entity = member ?? visitor?.entity;
      if (!entity) { await settle(false); continue; }
      expires = visitor?.expires;
      const since = visitor ? visitor.joinedAt : await memberships.since(entity, invoke);
      if (since == null) { await settle(false); continue; }
      const allowed = async () => {
        guard();
        return !target || store.eligible(account, userId, target);
      };
      const page = visitor ? batches.visitor(entity, request) : await batches.member(entity, request, since);
      const get = async (id: number) => {
        if (!await allowed()) throw paused;
        const message = await (id === messageId ? page.message(id) : page.root(id));
        if (!await allowed()) throw paused;
        return message;
      };
      const message = await get(messageId);
      if (!message || message.date < since) { await settle(false); continue; }
      let resolved = true;
      await processMessage(message, undefined, get, visitor ? chatId : undefined, async () => { resolved = false; }, item);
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
