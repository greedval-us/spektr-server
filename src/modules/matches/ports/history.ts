export type Visitor = { id: string; chatId: string; kind: 'username' | 'invite_hash'; value: string; since: number };
export type Snapshot = { startedAt: number; visitors: Visitor[]; cursors: Map<string, number> };
export interface HistoryStore {
  snapshot(account: string, userId: string, start: number): Promise<Snapshot>;
  advance(userId: string, chatId: string, topic: number, cursor: number): Promise<void>;
  eligible(account: string, userId: string, visitor: Visitor): Promise<boolean>;
}

export type DiscussionKey = { userId: string; channelId: string; groupId: string };
export type DiscussionState = { cursor: number; offsetId: number; startedAt: number };

export interface DiscussionStore {
  open(key: DiscussionKey, startedAt?: number): Promise<DiscussionState>;
  advance(update: DiscussionKey & { cursor: number }): Promise<void>;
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
