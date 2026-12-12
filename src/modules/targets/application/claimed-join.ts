import { targetStatus } from '../../../contracts/targets.js';
import { failure } from '../../../errors.js';
import { isOperationError, targetReference, type Inspection, type TargetReference, type TargetRow,
  type TargetStatus } from '../domain/target.ts';
import type { TelegramAccount } from '../ports/accounts.ts';
import type { ClaimedJoin } from '../ports/repository.ts';

const finishedStatuses = new Set<TargetStatus>([targetStatus.failed, targetStatus.joined, targetStatus.alreadyMember,
  targetStatus.left, targetStatus.needsInvite]);

export function nextJoinAction(status: TargetStatus, chatId: string, inspection?: Inspection) {
  if (finishedStatuses.has(status)) return 'complete';
  if (status === targetStatus.awaitingApproval) return 'check-approval';
  if (!inspection) return 'inspect';
  if (chatId && inspection.chatId && inspection.chatId !== chatId) throw failure('FAILED_PRECONDITION');
  return inspection.status === targetStatus.joined ? 'record-membership' : 'join';
}

async function checkApproval(reference: TargetReference, account: TelegramAccount, store: ClaimedJoin) {
  if (reference.chatId && await store.confirmedApproval()) return store.save(targetStatus.joined, reference.chatId);
  // A username without its original peer ID may now belong to a different chat.
  if (!reference.chatId && reference.kind === 'username') return store.save(targetStatus.awaitingApproval, null);
  const current = await account.inspect(reference);
  if (reference.chatId && current.chatId && reference.chatId !== current.chatId) throw failure('INVALID_ARGUMENT');
  const confirmed = current.status === targetStatus.joined && current.chatId;
  return store.save(confirmed ? targetStatus.joined : targetStatus.awaitingApproval, current.chatId);
}

export async function joinClaimed(row: TargetRow, account: TelegramAccount, store: ClaimedJoin,
  inspected?: Inspection): Promise<TargetRow> {
  const reference = targetReference(row);
  try {
    const action = nextJoinAction(row.status, reference.chatId);
    if (action === 'complete') return row;
    if (action === 'check-approval') return await checkApproval(reference, account, store);
    const peer = inspected ?? await account.inspect(reference);
    if (nextJoinAction(row.status, reference.chatId, peer) === 'record-membership') {
      return await store.save(targetStatus.joined, peer.chatId);
    }
    // Reserve the peer before Telegram sees the request, including joins through aliases.
    const reserved = await store.save(targetStatus.joining, peer.chatId);
    const result = await account.join({ ...reference, chatId: peer.chatId || reference.chatId }, store.reserveAttempt);
    if (result.status === 'deferred') return reserved;
    return await store.save(result.status, result.chatId, result.alreadyMember !== true);
  } catch (error) {
    if (isOperationError(error)) await store.recordError(error);
    throw error;
  }
}
