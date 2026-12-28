import type { measureCollection } from './collection-metrics.ts';
export type Identity = { accountName: string; userId: string; chatId: string };
export type Setting = Identity & { ignoreEdits: boolean; mode: string; revision: string };
export const sourcePageSize = 50;
export type Source = Setting & {
  accessStatus: string; archivedReplies?: number;
  reviewWaitReplies?: number; missingRoots?: number; dependentReplies?: number;
  protectedReplies?: number; beforeJoinReplies?: number;
  dueReplies: number; recovering: number; nextReplyAt: string; replyReasons: Record<string, number>;
  historyBoundary?: {boundaryReason:string; retryAt:number} | null;
  historyCursor: string; conflict: boolean; title: string; paused: boolean; scenario: string; pending: number; exhausted: number;
};
export type Command = Identity & { revision: string; action: string };
export type AccessEntry = Identity & {
  status: string; title: string; username: string; reason: string; lastError: string;
  revision: string; failureCount: number; archivedReplies: number; pendingReplies: number;
  firstFailedAt: string; lastCheckedAt: string; nextCheckAt: string;
  historyCursor: string; replacementAccount: string; canReassign: boolean; canCheck: boolean;
  events: { occurredAt: string; reason: string; status: string }[];
};
export interface GroupAccess {
  list(filter: string, search: string, offset: number): Promise<{
    accessRegistry: boolean; sources: never[]; total: number; unavailableGroups: AccessEntry[];
  }>;
  control(input: Command): Promise<Record<string, never>>;
}
export type DeferredInfo = {
  queueState?: string; reviewAfter?: string; relatedReplies?: number; messageId: number; parentId: number; rootId: number; edited: boolean; attempts: number;
  reason: string; stage: string; result: string; rpc: string; checkedAt: string; retryAt: string;
};
export interface SourceStore {
  metrics?(): ReturnType<typeof measureCollection>;
  deferred(identity: Identity, afterId: number): Promise<{ items: DeferredInfo[]; hasMore: boolean }>;
  list(search: string, offset: number): Promise<Source[]>;
  settings(): Promise<Setting[]>;
  change(input: Command): Promise<void>;
}
