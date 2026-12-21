import { failure } from '../../../../errors.js';
import { rpcErrorName } from '../../../../telegram/group-errors.js';
import { isMissingPost, isVisitorRestriction } from './discussion-receipts.js';

const inaccessiblePeers = new Set([
  'CHANNEL_INVALID', 'CHAT_INVALID', 'CHAT_ID_INVALID', 'PEER_ID_INVALID',
  'CHANNEL_PUBLIC_GROUP_NA', 'USER_BANNED_IN_CHANNEL', 'CHANNEL_BANNED',
]);

// A failed peer lookup is not proof of deletion. Keep it distinct from a missing message.
export function conversationError(error: unknown) {
  const name = rpcErrorName(error);
  if (isMissingPost(error) || name === 'MESSAGE_ID_INVALID' || name === 'MESSAGE_IDS_EMPTY') {
    return failure('NOT_FOUND');
  }
  if (isVisitorRestriction(error) || inaccessiblePeers.has(name) ||
      (error instanceof Error && error.message.startsWith('Could not find the input entity for '))) {
    return failure('PERMISSION_DENIED');
  }
  return error;
}
