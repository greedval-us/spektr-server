import type { TransferChat } from '../domain/transfer.ts';

export type TransferRequest = {
  chats: Iterable<TransferChat>;
  detachedIds: string[];
  sessionNames: string[] | null;
};
export type TransferCounts = { queuedCount: number; coveredCount: number; needsInviteCount: number };

// The caller owns the transaction. Transfer and account deletion must commit together.
export type TransferCoverage<Transaction> =
  (transaction: Transaction, request: TransferRequest) => Promise<TransferCounts>;
