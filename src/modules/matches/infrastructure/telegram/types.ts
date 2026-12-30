import type { SweepTrace } from './sweep-reads.ts';
import type { MonitoringWindow } from '../../domain/history-position.ts';
import type { SweepBudget } from '../../domain/sweep-budget.ts';
import type { LocalResources, ReadPressure } from '../../application/write-load.ts';
import type { IdleChecks } from '../../domain/idle-checks.ts';
import type { Api } from 'teleproto';
import type { SessionHealth } from '../../../sessions/domain/session-health.ts';
import type { Invoke, RuntimeEntry, TelegramConnection } from '../../../../telegram/types.ts';
import type { DiscussionOrigin, IncomingMessage } from '../../domain/message.ts';
import type { DiscussionKey, DiscussionState, DiscussionStore, Edit, HistoryStore, ReplyIds, Snapshot, UnreadWaitStore, Visitor } from '../../ports/history.ts';
import type { createDiscussionUpdates } from './discussion-updates.js';
import type { SweepMemberships } from './sweep-memberships.ts';
import type { DiscussionPost } from './discussion-post.ts';
import type { DiscussionProgress } from '../../domain/discussion-progress.ts';
import type { createDiscussionResolver } from './discussion-origin.js';

export type MessageEntry = RuntimeEntry & { monitoring?: MonitoringWindow; discussions?: ReturnType<typeof createDiscussionUpdates>; idleChecks?: IdleChecks };
export type LoadRoot = {
  (id: number): Promise<Api.Message | undefined>;
  recover?(id: number): Promise<DiscussionOrigin | null | undefined>;
};
export type FetchRoots = (ids: number[]) => Promise<readonly (Api.Message | null | undefined)[]>;
export type VerifyPost = (postId: number, rootId: number) => Promise<boolean>;
export type ProcessMessage = (message: Api.Message, origin?: DiscussionOrigin, loadRoot?: LoadRoot, visitorId?: string, defer?: () => Promise<void>, edit?: Edit) => Promise<void>;

export interface MessageHandlerOptions {
  pressure?: ReadPressure | undefined;
  historyEnabled?: boolean;
  deferred?: HistoryStore['deferred'] | undefined;
  onMessage(message: IncomingMessage): Promise<void>;
  shouldRead(): boolean;
  canReadChat?(account: string, userId: string, chatId: string): boolean;
  isStopping(): boolean;
}

export type Scan = (options: {
  trace?: SweepTrace;
  signal?: AbortSignal;
  retryPause?: () => Promise<void>;
  processMessage: ProcessMessage; isActive(): boolean; pause(): void | Promise<void>;
}) => Promise<void>;
export interface ReaderOptions {
  accountName?: string;
  pressure?: ReadPressure | undefined;
  health?: SessionHealth | undefined;
  userId: string;
  waits: Pick<UnreadWaitStore, 'remaining' | 'postpone'>;
  scan: Scan & { nextDelay?: () => number };
  isActive(): boolean;
  processMessage: ProcessMessage;
  schedule?: { sweepMs: number; minimumSweepGapMs: number; retryMs: number; requestGapMs: number;
    retryJitter?: number; maxRetryMs?: number; readRetryMs?: number };
}
type UpdateHooks = {
  localResources?: LocalResources | undefined;
  getHintedPosts?: ((channel: Api.Channel) => DiscussionPost[]) | undefined;
  rememberRestrictedThread?: ((origin: DiscussionOrigin) => void) | undefined;
};
export type HistoryOptions = UpdateHooks & {
  onWindow?(window: MonitoringWindow): void;
  idleChecks?: IdleChecks;
  health?: SessionHealth | undefined;
  account?: string;
  historyStore?: HistoryStore | undefined;
  userId?: string | undefined;
  discussionStore?: DiscussionStore | undefined;
  canReadChat?(id: string): boolean;
  commentsEnabled?(id: string): boolean;
  discussionPagesPerSweep?: number;
  changedDiscussions?: Set<string>;
  observeDialogs?: ReturnType<typeof createDiscussionUpdates>['observeDialogs'] | undefined;
};

export type Dialog = {
  visitor?: Visitor;
  expires?: number;
  entity: Api.Channel | Api.Chat;
  joinedAt?: number | null | undefined;
  discussion?: false;
};
export type Forum = Dialog & {
  topics: {
    offsets: Set<string>; complete: Map<number, boolean>; offsetTopic: number; offsetDate: number; offsetId: number;
    count?: number; changed?: boolean; idle?: boolean;
  };
};
export type Unread = Dialog & { cursor: number; top?: number; initialSince?: number; topicId?: number; topics?: never };
export type DiscussionDialog = { entity: Api.Channel; discussion: true };
export type HistoryPage = Forum | Unread | DiscussionDialog;
export type HistoryTask = HistoryPage | { lookup: Visitor; discussion?: false };

export interface MessageReader {
  client: Pick<TelegramConnection, 'getMessages'>;
  request<T>(run: () => Promise<T>, method?: string): Promise<T>;
}
export type ReadOptions = MessageReader & {
  fresh?: Pick<MessageReader,'request'>;
  sharedPages?: DiscussionSweep['sharedPages'];
  memberships?: SweepMemberships;
  invoke: Invoke; check(): void; processMessage: ProcessMessage;
  snapshot?: Snapshot | undefined;
  advance?: ((topic: number, cursor: number, expected: number) => Promise<void>) | undefined;
  eligible?: (() => Promise<boolean>) | undefined;
  defer?: ((id: number, ids: ReplyIds) => Promise<void>) | undefined;
  stalled?: () => void;
  processedThrough?(date: number, more: boolean): void;
  unavailable?: () => void;
};
export type DiscussionOptions = Pick<ReadOptions, 'client' | 'request' | 'invoke' | 'processMessage'> & UpdateHooks & {
  forWork?(kind: 'fresh' | 'recovery'): Pick<MessageReader,'request'> & { invoke: Invoke };
  boundaries?: Snapshot['boundaries'];
  sweep?: DiscussionSweep;
  hinted?: boolean;
  recentOnly?: boolean;
  budget?: SweepBudget;
  localProgress?: boolean;
  channel: Api.Channel;
  store: DiscussionStore;
  monitoringStartedAt: number;
  userId: string;
  isActive(): boolean;
  onLinkedGroup?(id: string): void;
  onEmptyGroup?(id: string): void;
  onCompleteGroup?(id: string, count: number): void;
  onCheckpoint?(group: string, cursor: number): void;
  onVerified?(origin: DiscussionOrigin, id: number, date: number): void;
  onRecentGroup?(count: number): void;
  onSampled?(groupId: string, cursor: number, topId: number): void;
  route?: { groupId: string; postId: number } | undefined;
  discoveryPost?: number | undefined;
  onRouteMiss?(): void;
  onCacheHit?(): void;
};
export type LinkedGroup = { channelId: string; groupId: string; protectedChat: boolean };
export type DiscussionSweep = {
  probes?: Map<string, { groupId: string; peer: Api.TypeInputPeer; cursor: number; expires: number }>;
  sharedPages?: Map<string, { after: number; page: Api.Message[]; expires: number }>;
  progress: DiscussionProgress;
  links: Map<string, {
    expires: number;
    stableUntil?: number;
    linked: LinkedGroup & { group: Api.Channel | undefined };
    resolve: ReturnType<typeof createDiscussionResolver>;
    protectedPosts: Set<number>;
  }>;
  sampled: Set<string>;
};
export type ThreadOptions = DiscussionOptions & Omit<LinkedGroup, 'channelId'>;
export type ThreadState = {
  key: DiscussionKey; state: DiscussionState; peer: Api.TypeInputPeer; since: number; previous: number;
};
export type ThreadPage = {
  post: DiscussionPost; peer: Api.TypeInputPeer; since: number; root: Api.Message; origin: DiscussionOrigin;
  protectedThread: boolean; cursor: number;
};
export type GroupPage = { page: Api.Message[]; peer: Api.TypeInputPeer; start: number };
