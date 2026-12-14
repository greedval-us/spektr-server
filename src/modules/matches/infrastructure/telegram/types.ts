import type { SweepBudget } from '../../domain/sweep-budget.ts';
import type { Api } from 'teleproto';
import type { SessionHealth } from '../../../sessions/domain/session-health.ts';
import type { Invoke, RuntimeEntry, TelegramConnection } from '../../../../telegram/types.ts';
import type { Discussion, IncomingMessage } from '../../domain/message.ts';
import type { DiscussionKey, DiscussionState, DiscussionStore, HistoryStore, Snapshot, UnreadWaitStore, Visitor } from '../../ports/history.ts';
import type { createDiscussionUpdates } from './discussion-updates.js';

export type MessageEntry = RuntimeEntry & { discussions?: ReturnType<typeof createDiscussionUpdates> };
export type LoadRoot = (id: number) => Promise<Api.Message | undefined>;
export type FetchRoots = (ids: number[]) => Promise<readonly (Api.Message | null | undefined)[]>;
export type VerifyPost = (postId: number, rootId: number) => Promise<boolean>;
export type ProcessMessage = (message: Api.Message, origin?: Discussion, loadRoot?: LoadRoot, visitorId?: string, defer?: () => Promise<void>, edited?: boolean) => Promise<void>;

export interface MessageHandlerOptions {
  deferred?: HistoryStore['deferred'] | undefined;
  onMessage(message: IncomingMessage): Promise<void>;
  shouldRead(): boolean;
  canReadChat?(account: string, userId: string, chatId: string): boolean;
  isStopping(): boolean;
}

export type Scan = (options: {
  processMessage: ProcessMessage; isActive(): boolean; pause(): void | Promise<void>;
}) => Promise<void>;
export interface ReaderOptions {
  health?: SessionHealth | undefined;
  userId: string;
  waits: Pick<UnreadWaitStore, 'remaining' | 'postpone'>;
  scan: Scan;
  isActive(): boolean;
  processMessage: ProcessMessage;
  schedule?: { sweepMs: number; minimumSweepGapMs: number; retryMs: number; requestGapMs: number };
}
type UpdateHooks = {
  getHintedPosts?: ((channel: Api.Channel) => Api.Message[]) | undefined;
  rememberRestrictedThread?: ((origin: Discussion) => void) | undefined;
};
export type HistoryOptions = UpdateHooks & {
  health?: SessionHealth | undefined;
  account?: string;
  historyStore?: HistoryStore | undefined;
  userId?: string | undefined;
  discussionStore?: DiscussionStore | undefined;
  canReadChat?(id: string): boolean;
  commentsEnabled?(id: string): boolean;
  discussionPagesPerSweep?: number;
};

export type Dialog = {
  visitor?: Visitor;
  expires?: number;
  entity: Api.Channel | Api.Chat;
  joinedAt?: number | null | undefined;
  discussion?: false;
};
export type Forum = Dialog & { topics: { seen: Set<number>; offsetTopic: number; offsetDate: number; offsetId: number } };
export type Unread = Dialog & { cursor: number; top?: number; initialSince?: number; topicId?: number; topics?: never };
export type DiscussionDialog = { entity: Api.Channel; discussion: true };
export type HistoryPage = Forum | Unread | DiscussionDialog;
export type HistoryTask = HistoryPage | { lookup: Visitor; discussion?: false };

export interface MessageReader {
  client: Pick<TelegramConnection, 'getMessages'>;
  request<T>(run: () => Promise<T>): Promise<T>;
}
export type ReadOptions = MessageReader & {
  invoke: Invoke; check(): void; processMessage: ProcessMessage;
  snapshot?: Snapshot | undefined;
  advance?: ((topic: number, cursor: number) => Promise<void>) | undefined;
  eligible?: (() => Promise<boolean>) | undefined;
  defer?: ((id: number) => Promise<void>) | undefined;
  stalled?: () => void;
  unavailable?: () => void;
};
export type DiscussionOptions = Pick<ReadOptions, 'client' | 'request' | 'invoke' | 'processMessage'> & UpdateHooks & {
  budget?: SweepBudget;
  localProgress?: boolean;
  channel: Api.Channel;
  store: DiscussionStore;
  monitoringStartedAt: number;
  userId: string;
  isActive(): boolean;
  onLinkedGroup?(id: string): void;
};
export type LinkedGroup = { channelId: string; groupId: string; protectedChat: boolean };
export type ThreadOptions = DiscussionOptions & Omit<LinkedGroup, 'channelId'>;
export type ThreadState = {
  key: DiscussionKey; state: DiscussionState; peer: Api.TypeInputPeer; since: number; previous: number;
};
export type ThreadPage = {
  post: Api.Message; peer: Api.TypeInputPeer; since: number; root: Api.Message; origin: Discussion;
  protectedThread: boolean; cursor: number;
};
export type GroupPage = { page: Api.Message[]; peer: Api.TypeInputPeer; start: number };
