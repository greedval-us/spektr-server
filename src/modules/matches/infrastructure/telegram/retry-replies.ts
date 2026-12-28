import type { Api } from 'teleproto';
import type { HistoryStore, PendingReply, ReplyOutcome, Snapshot } from '../../ports/history.ts';
import type { MessageReader, ProcessMessage } from './types.ts';
import type { Invoke } from '../../../../telegram/types.ts';
import { visitorHistory, previewActive, visitorAccessDenied } from './visitor-history.ts';
import { latestReplies } from '../../domain/reply-revisions.ts';
import { monitoringStart } from '../../domain/history-position.ts';
import { paused } from './history-access.ts';
import { ReplyInspection } from './reply-check.ts';
import { MemberReplyContext } from './member-reply-context.ts';
import { ReplyBatches } from './reply-batches.ts';
import { historyDeferred } from './reply-history-probe.ts';
import { SweepMemberships } from './sweep-memberships.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';

type RetryOptions = Pick<MessageReader, 'client'> & {
  memberships?: SweepMemberships;
  due?: PendingReply[];
  checkpoint?(): Promise<void>;
  check?(): void; failed?(chatId: string, transient: boolean): void;
  requestsFor(check: () => void, chatId: string): { invoke: Invoke; request: MessageReader['request'] };
  snapshot: Snapshot; store: HistoryStore; account: string; userId: string;
  readable: Map<string, Api.Channel | Api.Chat>; canRead(id: string): boolean; processMessage: ProcessMessage;
};

function readableMember(member: Api.Channel | Api.Chat, chatId: string) {
  return dialogMembership(member)?.chatId === chatId && !member.noforwards &&
    !('bannedRights' in member && member.bannedRights?.viewMessages) &&
    !('min' in member && (member.min || member.accessHash == null));
}

export async function retryReplies(options: RetryOptions) {
  const { store, account, userId, snapshot, readable, canRead, processMessage } = options;
  const due = latestReplies(options.due ?? await store.deferred.due(userId));
  const context = new MemberReplyContext(readable, canRead);
  const batches = new ReplyBatches(options.client, due);
  const memberships = options.memberships ?? new SweepMemberships();
  for (const item of due) {
    await options.checkpoint?.();
    options.check?.();
    const { chatId, messageId } = item;
    const check = new ReplyInspection();
    const settle = (resolved: ReplyOutcome) => store.deferred.settle(userId, item, resolved, check);
    try {
      let expires: number | undefined;
      const member = readable.get(chatId);
      if (member ? !readableMember(member, chatId) : item.diagnostic) {
        if (item.diagnostic) throw paused;
        await settle('access');
        continue;
      }
      const guard = () => {
        options.check?.();
        if (!canRead(chatId) || readable.get(chatId) !== member || (member && !readableMember(member, chatId)) ||
            (expires !== undefined && !previewActive(expires))) throw paused;
      };
      guard();
      const { invoke, request } = options.requestsFor(guard, chatId);
      const target = !member && snapshot.visitors.find(row => row.chatId === chatId);
      if (target && !await store.eligible(account, userId, target)) throw paused;
      const visitor = target
        ? await batches.preview(chatId, () => visitorHistory(invoke, target, snapshot)) : undefined;
      const entity = member ?? visitor?.entity;
      if (!entity) { await settle('access'); continue; }
      expires = visitor?.expires;
      const joined = visitor ? visitor.joinedAt : await memberships.since(entity, invoke);
      if (joined == null) { await settle('access'); continue; }
      const since = Math.max(joined, monitoringStart(snapshot, chatId));
      const allowed = async () => {
        guard();
        const eligible = !target || await store.eligible(account, userId, target);
        guard();
        return eligible;
      };
      if (!await allowed()) throw paused;
      check.start('message', 'message_missing');
      const page = await batches.page(entity, request, since, Boolean(visitor));
      const get = async (id: number) => {
        if (!await allowed()) throw paused;
        if (id === messageId) return page.message(id);
        check.start('root');
        check.rootId = id;
        let message = await page.root(id);
        if (!message) {
          if (!await allowed()) throw paused;
          if (check.parentId === id) check.start('parent');
          message = await page.parent(id);
        }
        check.root(id, chatId, message, Boolean(visitor));
        if (!await allowed()) throw paused;
        return message;
      };
      const message = await get(messageId);
      if (!message && page.rejected.has(messageId)) check.result = 'message_unverified';
      if (!message || message.date < since) { await settle(message ? 'before_join' : 'missing'); continue; }
      check.message(message);
      if (member) get.recover = async (id: number) => {
        const root = await get(id);
        const origin = await context.recover(member, message, id, root, check, sourceId =>
          options.requestsFor(() => {
            guard();
            if (!canRead(sourceId)) throw paused;
          }, sourceId).invoke);
        guard();
        return origin;
      };
      let resolved = true;
      await processMessage(message, undefined, get, visitor ? chatId : undefined, async () => { resolved = false; }, item);
      options.check?.();
      if (!await allowed()) throw paused;
      await settle(resolved || check.unresolved());
    } catch (error) {
      if (error === historyDeferred) {
        options.check?.();
        check.result = 'history_deferred';
        await settle('transient');
        continue;
      }
      check.failed(error, error === paused ? 'paused' : visitorAccessDenied(error) ? 'denied' : 'failed');
      if (error === paused) await settle(null);
      else if (visitorAccessDenied(error)) await settle('access');
      else {
        options.check?.();
        const failure = safeError(error);
        if (failure.code === 'RESOURCE_EXHAUSTED') {
          check.result = 'limited';
          // A diagnostic write must never mask Telegram's account-wide backoff.
          await store.deferred.recordLimit?.(userId, item, check).catch(() => {});
          throw error;
        }
        if (failure.retryable) check.result = failure.code === 'DEADLINE_EXCEEDED' || check.rpc === 'TIMEOUT' ? 'timeout' : 'temporary';
        if (failure.code === 'PERMISSION_DENIED') check.result = 'denied';
        // A failed batch RPC says nothing about the individual replies.
        await settle(failure.retryable ? 'transient' : failure.code === 'PERMISSION_DENIED' ? 'access' : 'request_failed');
        options.failed?.(chatId, failure.retryable);
      }
    }
  }
}
