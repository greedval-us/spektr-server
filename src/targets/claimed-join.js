import { failure, operationCodes, targetReference } from './model.js';

const finishedStatuses = new Set(['failed', 'joined', 'already_member', 'left', 'needs_invite']);

export function nextJoinAction(status, chatId, inspection) {
  if (finishedStatuses.has(status)) return 'complete';
  if (status === 'awaiting_approval') return 'check-approval';
  if (!inspection) return 'inspect';
  if (chatId && inspection.chatId && inspection.chatId !== chatId) throw failure('FAILED_PRECONDITION');
  return inspection.status === 'joined' ? 'record-membership' : 'join';
}

async function checkApproval(reference, account, store) {
  if (reference.chatId && await store.confirmedApproval()) return store.save('joined', reference.chatId);
  // A username without its original peer ID may now belong to a different chat.
  if (!reference.chatId && reference.kind === 'username') return store.save('awaiting_approval', null);
  const current = await account.inspect(reference);
  if (reference.chatId && current.chatId && reference.chatId !== current.chatId) throw failure('INVALID_ARGUMENT');
  const confirmed = current.status === 'joined' && current.chatId;
  return store.save(confirmed ? 'joined' : 'awaiting_approval', current.chatId);
}

export async function joinClaimed(row, account, store, inspected) {
  const reference = targetReference(row);
  try {
    let action = nextJoinAction(row.status, reference.chatId, inspected);
    if (action === 'complete') return row;
    if (action === 'check-approval') return await checkApproval(reference, account, store);
    if (action === 'inspect') {
      inspected = await account.inspect(reference);
      action = nextJoinAction(row.status, reference.chatId, inspected);
    }
    if (action === 'record-membership') return await store.save('joined', inspected.chatId);
    // Reserve the peer before Telegram sees the request, including joins through aliases.
    const reserved = await store.save('joining', inspected.chatId);
    const result = await account.join({ ...reference, chatId: inspected.chatId || reference.chatId }, store.reserveAttempt);
    if (result.status === 'deferred') return reserved;
    return await store.save(result.status, result.chatId, result.alreadyMember !== true);
  } catch (error) {
    if (operationCodes.has(error.code)) await store.recordError(error);
    throw error;
  }
}
