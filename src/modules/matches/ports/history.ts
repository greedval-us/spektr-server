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
