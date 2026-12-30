import { collectionState } from './source-health.ts';
import { discussionCoverage } from './collection-metrics.ts';
import type { SessionHealth } from '../sessions/domain/session-health.ts';
import { replyDisposition } from '../matches/domain/reply-disposition.ts';
import { sourcePageSize } from './ports.ts';
import type { SourceStore, Identity, Command, GroupAccess } from './ports.ts';
import type { IncomingMessage } from '../matches/domain/message.ts';
import type { CollectionPressure } from '../matches/application/write-load.ts';
import type { TelegramMonitor } from '../../telegram/types.ts';
import { failure } from '../../errors.js';
import { positiveId, requireAccountName, requireChatId } from '../../request-validation.js';

const key = ({ accountName, userId, chatId }: Identity) => [accountName, userId, chatId].join(':');
const actions = new Set(['check', 'retry', 'messages', 'comments', 'all', 'off', 'edits_on', 'edits_off']);

export class SourceModes {
  #ignoreEdits = new Set<string>();
  #modes = new Map<string, string>();
  #store: SourceStore;
  #tail = Promise.resolve();
  constructor(store: SourceStore) { this.#store = store; }

  refresh = () => {
    const reload = this.#tail.then(async () => {
      const rows = await this.#store.settings();
      this.#ignoreEdits = new Set(rows.filter(row => row.ignoreEdits).map(key));
      this.#modes = new Map(rows.map(row => [key(row), row.mode]));
    });
    this.#tail = reload.catch(() => {});
    return reload;
  };

  mode(accountName: string, userId: string, chatId: string) {
    return this.#modes.get(key({ accountName, userId, chatId })) ?? 'all';
  }

  allows(message: IncomingMessage) {
    const user = message.details?.sessionUserId ?? '';
    const channel = message.details?.discussion?.channelId;
    const enabled = (id: string) => {
      if (message.liveEdit && this.#ignoreEdits.has(key({ accountName: message.account, userId: user, chatId: id }))) return false;
      const mode = this.mode(message.account, user, id);
      return mode === 'all' || mode === (channel ? 'comments' : 'messages');
    };
    return enabled(message.chatId) && (!channel || enabled(channel));
  }
}

export function createMonitoring(store: SourceStore, modes: SourceModes,
  monitor: Pick<TelegramMonitor, 'healthFor' | 'requestCheck'>, hasRules: () => boolean,
  revisions?: () => Promise<{ rulesRevision: string; activeRevision: string; rulesStale: boolean }>,
  writes?: Pick<CollectionPressure, 'snapshot' | 'resources'>, registry?: GroupAccess) {
  return {
    async list(search: string, offset: number, unavailableFilter?: string) {
      if (search.length > 120 || search.includes('\0') || !Number.isSafeInteger(offset) || offset < 0) throw failure('INVALID_ARGUMENT');
      if (unavailableFilter) {
        if (!registry) throw failure('FAILED_PRECONDITION');
        return registry.list(unavailableFilter,search.trim(),offset);
      }
      const rows = await store.list(search.trim(), offset);
      const metrics = await store.metrics?.().catch(() => undefined);
      const { samples, delivery, ...summary } = metrics ?? {};
      let incomplete = 0, pending = 0, exhausted = 0, delayed = 0, errors = 0;
      const sources = [];
      const enabled = hasRules();
      const connections = new Set<SessionHealth>();
      const sessions = new Map<string,SessionHealth>();
      for (const [index, row] of rows.entries()) {
        const archived = row.accessStatus === 'archived';
        const health = archived ? undefined : monitor.healthFor(row.accountName, row.userId);
        if (enabled && health) {
          connections.add(health);
          sessions.set(row.userId, health);
        }
        const reading = row.paused || row.mode === 'off' ? 'paused' : !health ? 'offline' : !enabled ? 'no_rules' :
          health.waiting ? 'waiting' : health.stalled ? 'stale' : health.reading(row.chatId);
        const unavailable = ['membership_missing', 'detached', 'awaiting_approval'].includes(row.accessStatus);
        const state = archived ? 'archived' : unavailable ? 'unavailable' :
          reading === 'current' && row.pending ? 'retrying' : reading;
        const sample = health?.discussions?.report(row.chatId);
        const phase = health?.commentsState(row.chatId) ?? '';
        const commentsState = row.mode === 'messages' || state === 'paused' ? 'paused' :
          ['unavailable','error','paused'].includes(phase) ? phase :
          sample?.behind ? sample.stalled ? 'stalled' : sample.recentCheckedAt ? 'recovering' : 'lagging' : phase;
        const historyLagSeconds = ['current', 'checking', 'lagging', 'retrying'].includes(state)
          ? health?.historyLag?.(row.chatId) : undefined;
        if (!archived) {
          if (state !== 'paused' && (!['current', 'visitor'].includes(state) || row.historyBoundary || row.conflict ||
            row.exhausted || row.pending || (commentsState && commentsState !== 'paused' && commentsState !== 'current'))) incomplete++;
          pending += row.pending;
          exhausted += row.exhausted;
          if (row.historyBoundary || historyLagSeconds || ['lagging','stale'].includes(state) ||
            ['lagging','stalled','recovering'].includes(commentsState)) delayed++;
          if (state === 'error' || commentsState === 'error') errors++;
        }
        if (index >= offset && index < offset + sourcePageSize) {
          const discussion = commentsState === 'current' || (['recovering','lagging','stalled'].includes(commentsState) && sample?.behind)
            ? sample : undefined;
          const commentLatency = samples?.read(row.userId,row.chatId);
          const sessionCommentLatency = samples?.read(row.userId);
          sources.push({ ...row, state, commentsState,
            ...(commentLatency && {commentLatency}), ...(sessionCommentLatency && {sessionCommentLatency}),
            collectionState: collectionState({state,phase,behind:sample?.behind,blocked:!!row.historyBoundary || !!sample?.boundaryReason,
              stalled:sample?.stalled,exhausted:row.exhausted,pending:row.pending}), checkedAt: health?.checkedAt(row.chatId) ?? '',
            ...(historyLagSeconds !== undefined && { historyLagSeconds }),
            ...(discussion && { discussion }) });
        }
      }
      const resources = writes?.resources?.snapshot();
      const coverage = offset === 0 && !search && metrics ? discussionCoverage(connections) : undefined;
      const performance = offset === 0 && !search && metrics ? {
        ...summary, ...(resources && { deliveryWidth: resources.deliveryWidth }),
        ...(coverage && { discussionCoverage: coverage }),
        ...(delivery && { commentDelivery: delivery(sessions) }),
        ...(resources?.cpuPercent !== undefined && { cpuPercent: resources.cpuPercent }),
      } : undefined;
      return { ...(registry && {accessRegistry:true}), ...(performance && { performance }), ...await revisions?.(), ...(writes && { writes: writes.snapshot() }),
        sources, incomplete, total: rows.length, pending, exhausted, delayed, errors };
    },
    async deferred(identity: Identity, afterId: number) {
      requireAccountName(identity.accountName);
      positiveId(identity.userId);
      requireChatId(identity.chatId);
      if (!Number.isInteger(afterId) || afterId < 0 || afterId > 0x7fffffff) throw failure('INVALID_ARGUMENT');
      const page = await store.deferred(identity, afterId);
      return { ...page, items: page.items.map(row => ({ ...row, disposition: replyDisposition(row.reason) })) };
    },
    async control(input: Command) {
      const { accountName, userId, chatId, action, revision } = input;
      requireAccountName(accountName);
      positiveId(userId);
      requireChatId(chatId);
      if (registry && (action==='access_check' || action==='reassign')) return registry.control(input);
      if (!actions.has(action) || !/^(0|[1-9]\d{0,18})$/.test(revision)) throw failure('INVALID_ARGUMENT');
      const manual = action === 'check' || action === 'retry';
      if (manual) {
        const health = monitor.healthFor(accountName, userId);
        if (!hasRules() || !health) throw failure('FAILED_PRECONDITION');
        // A live access change can precede the next membership snapshot.
        if (action === 'retry' && ['protected', 'unavailable', 'visitor'].includes(health.reading(chatId))) {
          throw failure('FAILED_PRECONDITION');
        }
      }
      await store.change(input);
      if (!manual) await modes.refresh();
      if (!monitor.requestCheck(accountName, userId, chatId) && manual) throw failure('FAILED_PRECONDITION');
      return {};
    },
  };
}
