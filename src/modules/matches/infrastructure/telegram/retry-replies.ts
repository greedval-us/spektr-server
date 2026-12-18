import type { Api } from 'teleproto';
import type { HistoryStore, PendingReply, ReplyOutcome, Snapshot } from '../../ports/history.ts';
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
  check?(): void; failed?(chatId: string, transient: boolean): void;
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
    const settle = (resolved: ReplyOutcome) => store.deferred.settle(userId, item, resolved);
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
      if (target && !await store.eligible(account, userId, target)) throw paused;
      const visitor = target
        ? await batches.preview(chatId, () => visitorHistory(invoke, target, snapshot)) : undefined;
      const entity = member ?? visitor?.entity;
      if (!entity) { await settle('access'); continue; }
      expires = visitor?.expires;
      const since = visitor ? visitor.joinedAt : await memberships.since(entity, invoke);
      if (since == null) { await settle('access'); continue; }
      const allowed = async () => {
        guard();
        const eligible = !target || await store.eligible(account, userId, target);
        guard();
        return eligible;
      };
      if (!await allowed()) throw paused;
      const page = await batches.page(entity, request, since, Boolean(visitor));
      const get = async (id: number) => {
        if (!await allowed()) throw paused;
        const message = await (id === messageId ? page.message(id) : page.root(id));
        if (!await allowed()) throw paused;
        return message;
      };
      const message = await get(messageId);
      if (!message || message.date < since) { await settle(message ? 'before_join' : 'missing'); continue; }
      let resolved = true;
      await processMessage(message, undefined, get, visitor ? chatId : undefined, async () => { resolved = false; }, item);
      options.check?.();
      await settle(await allowed() ? resolved : null);
    } catch (error) {
      if (error === paused) await settle(null);
      else if (visitorAccessDenied(error)) await settle('access');
      else {
        options.check?.();
        const failure = safeError(error);
        if (failure.code === 'RESOURCE_EXHAUSTED') throw error;
        // A failed batch RPC says nothing about the individual replies.
        await settle(failure.retryable ? 'transient' : failure.code === 'PERMISSION_DENIED' ? 'access' : 'request_failed');
        options.failed?.(chatId, failure.retryable);
      }
    }
  }
}
