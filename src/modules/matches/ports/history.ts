import type { BoundaryRegistry } from '../domain/boundary-registry.ts';
import type { MonitoringWindow } from '../domain/history-position.ts';

export type Visitor = { id: string; chatId: string; kind: 'username' | 'invite_hash'; value: string; since: number };
export type Snapshot = MonitoringWindow & { boundaries?: BoundaryRegistry; lastDiscussionId: string | null; lastHistoryChat: string | null; visitors: Visitor[]; cursors: Map<string, number> };
export type Edit = { edited?: boolean; editPts?: number | undefined };
export type ReplyIds = { parentId?: number; rootId?: number };
export type ReplyCheck = ReplyIds & { stage: string; result: string; rpc?: string };
export type Reply = Edit & ReplyIds & { chatId: string; messageId: number };
export type PendingReply = Reply & { revision: string; attempts?: number; diagnostic?: boolean };
export interface EditReceipt {
  finish(retry: boolean): Promise<void>;
}
export type RootFailure = 'root_missing' | 'root_restricted' | 'root_unverified';
export type ReplyOutcome = RootFailure | boolean | null | 'transient' | 'access' | 'before_join' | 'missing' | 'request_failed';
export interface ReplyQueue {
  beginEdit?(userId: string, item: Reply): Promise<EditReceipt>;
  enqueue(userId: string, item: Reply): Promise<void>;
  nextDelay?(userId: string, readable: ReadonlySet<string>): Promise<number | undefined>;
  due(userId: string, priority?: ReadonlySet<string>, members?: ReadonlySet<string>, readable?: ReadonlySet<string>): Promise<PendingReply[]>;
  recordLimit?(userId: string, item: PendingReply, check: ReplyCheck): Promise<void>;
  settle(userId: string, item: PendingReply, resolved: ReplyOutcome, check?: ReplyCheck): Promise<void>;
}
export interface HistoryStore {
  deferred: ReplyQueue;
  saveHistoryPosition(userId: string, chatId: string): Promise<void>;
  saveDiscussionPosition(userId: string, channelId: string): Promise<void>;
  snapshot(account: string, userId: string, start: number): Promise<Snapshot>;
  advance(userId: string, chatId: string, topic: number, cursor: number, expected?: number): Promise<void>;
  eligible(account: string, userId: string, visitor: Visitor): Promise<boolean>;
}

export type DiscussionKey = { userId: string; channelId: string; groupId: string };
export type Gap = { floor: number; before: number };
export type RecentRange = Gap & { top: number; gaps?: Gap[] };
export type DiscussionState = { recent?: RecentRange; cursor: number; offsetId: number; startedAt: number };

export interface DiscussionStore {
  open(key: DiscussionKey, startedAt?: number): Promise<DiscussionState>;
  saveRecent(key: DiscussionKey, range: RecentRange, expected?: RecentRange | null): Promise<void>;
  advance(update: DiscussionKey & { cursor: number }, expected?: number): Promise<void>;
  threadPosition(key: DiscussionKey): Promise<number>;
  saveThreadPosition(update: DiscussionKey & { postId: number }): Promise<void>;
  setRotation(update: DiscussionKey & { offsetId: number }): Promise<void>;
  threadCursors(query: DiscussionKey & { postIds: number[] }): Promise<Map<number, number>>;
  advanceThread(update: DiscussionKey & { postId: number; cursor: number }, expected?: number): Promise<void>;
}

export type Restriction = { method: string; reason: 'PEER_FLOOD' | 'FROZEN_METHOD_INVALID' };
export interface UnreadWaitStore {
  restrictions(userId: string): Promise<Restriction[]>;
  restrict(userId: string, method: string, reason: Restriction['reason']): Promise<void>;
  remaining(userId: string): Promise<number>;
  postpone(userId: string, seconds: number): Promise<{ retryAt: string; remainingMs: number }>;
}
