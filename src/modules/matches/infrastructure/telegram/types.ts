import type { Api } from 'teleproto';
import type { Invoke, RuntimeEntry, TelegramConnection } from '../../../../telegram/types.ts';
import type { Discussion, IncomingMessage } from '../../domain/message.ts';
import type { DiscussionKey, DiscussionState, DiscussionStore, UnreadWaitStore } from '../../ports/history.ts';
import type { createDiscussionUpdates } from './discussion-updates.js';

export type MessageEntry = RuntimeEntry & { discussions?: ReturnType<typeof createDiscussionUpdates> };
export type LoadRoot = (id: number) => Promise<Api.Message | undefined>;
export type FetchRoots = (ids: number[]) => Promise<readonly (Api.Message | null | undefined)[]>;
export type VerifyPost = (postId: number, rootId: number) => Promise<boolean>;
export type ProcessMessage = (message: Api.Message, origin?: Discussion, loadRoot?: LoadRoot) => Promise<void>;

export interface MessageHandlerOptions {
  onMessage(message: IncomingMessage): Promise<void>;
  shouldRead(): boolean;
  canReadChat?(account: string, userId: string, chatId: string): boolean;
  isStopping(): boolean;
}

export type Scan = (options: {
  processMessage: ProcessMessage; isActive(): boolean; pause(): void | Promise<void>;
}) => Promise<void>;
export interface ReaderOptions {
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
  userId?: string | undefined;
  discussionStore?: DiscussionStore | undefined;
  canReadChat?(id: string): boolean;
  discussionPagesPerSweep?: number;
};

export type Dialog = {
  entity: Api.Channel | Api.Chat;
  joinedAt?: number | null | undefined;
  discussion?: false;
};
export type Forum = Dialog & { topics: { seen: Set<number>; offsetTopic: number; offsetDate: number; offsetId: number } };
export type Unread = Dialog & { cursor: number; top: number; topicId?: number; topics?: never };
export type DiscussionDialog = { entity: Api.Channel; discussion: true };
export type HistoryPage = Forum | Unread | DiscussionDialog;

export interface MessageReader {
  client: Pick<TelegramConnection, 'getMessages'>;
  request<T>(run: () => Promise<T>): Promise<T>;
}
export type ReadOptions = MessageReader & { invoke: Invoke; check(): void; processMessage: ProcessMessage };
export type DiscussionOptions = Omit<ReadOptions, 'check'> & UpdateHooks & {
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
