export type Visitor = { id: string; chatId: string; kind: 'username' | 'invite_hash'; value: string; since: number };
export type Snapshot = { startedAt: number; lastDiscussionId: string | null; lastHistoryChat: string | null; visitors: Visitor[]; cursors: Map<string, number> };
export type Reply = { edited?: boolean; chatId: string; messageId: number };
export interface ReplyQueue {
  enqueue(userId: string, item: Reply): Promise<void>;
  due(userId: string): Promise<Reply[]>;
  settle(userId: string, item: Reply, resolved: boolean | null): Promise<void>;
}
export interface HistoryStore {
  deferred: ReplyQueue;
  saveHistoryPosition(userId: string, chatId: string): Promise<void>;
  saveDiscussionPosition(userId: string, channelId: string): Promise<void>;
  snapshot(account: string, userId: string, start: number): Promise<Snapshot>;
  advance(userId: string, chatId: string, topic: number, cursor: number): Promise<void>;
  eligible(account: string, userId: string, visitor: Visitor): Promise<boolean>;
}

export type DiscussionKey = { userId: string; channelId: string; groupId: string };
export type DiscussionState = { cursor: number; offsetId: number; startedAt: number };

export interface DiscussionStore {
  open(key: DiscussionKey, startedAt?: number): Promise<DiscussionState>;
  advance(update: DiscussionKey & { cursor: number }): Promise<void>;
  threadPosition(key: DiscussionKey): Promise<number>;
  saveThreadPosition(update: DiscussionKey & { postId: number }): Promise<void>;
  setRotation(update: DiscussionKey & { offsetId: number }): Promise<void>;
  threadCursors(query: DiscussionKey & { postIds: number[] }): Promise<Map<number, number>>;
  advanceThread(update: DiscussionKey & { postId: number; cursor: number }): Promise<void>;
}

export type Restriction = { method: string; reason: 'PEER_FLOOD' | 'FROZEN_METHOD_INVALID' };
export interface UnreadWaitStore {
  restrictions(userId: string): Promise<Restriction[]>;
  restrict(userId: string, method: string, reason: Restriction['reason']): Promise<void>;
  remaining(userId: string): Promise<number>;
  postpone(userId: string, seconds: number): Promise<{ retryAt: string; remainingMs: number }>;
}
