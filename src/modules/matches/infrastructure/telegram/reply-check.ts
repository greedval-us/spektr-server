import { Api, utils } from 'teleproto';
import type { ReplyCheck, ReplyIds } from '../../ports/history.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { excludesCapture } from './message-dto.js';
import { rpcErrorName } from '../../../../telegram/group-errors.js';

// Never persist exception text, peer access hashes, message content or invite links.
const safeNames = new Set(['CHANNEL_PRIVATE', 'CHAT_FORBIDDEN', 'USER_NOT_PARTICIPANT', 'CHANNEL_INVALID',
  'MSG_ID_INVALID', 'TOPIC_ID_INVALID', 'PEER_ID_INVALID', 'CHAT_ID_INVALID', 'USER_BANNED_IN_CHANNEL',
  'INVITE_HASH_INVALID', 'INVITE_HASH_EXPIRED', 'TIMEOUT', 'RPC_CALL_FAIL', 'RPC_ERROR', 'INTERNAL', 'AUTH_KEY_UNREGISTERED']);

export function replyIds(message: Api.Message): ReplyIds {
  const header = message.replyTo;
  if (!(header instanceof Api.MessageReplyHeader)) return {};
  const parentId = header.replyToMsgId;
  const rootId = header.replyToTopId ?? parentId;
  return { ...(isTelegramMessageId(parentId) && { parentId }), ...(isTelegramMessageId(rootId) && { rootId }) };
}

export class ReplyInspection implements ReplyCheck {
  stage = 'access';
  result = 'not_readable';
  parentId?: number;
  rootId?: number;
  rpc?: string;

  start(stage: string, result = 'not_confirmed') {
    this.stage = stage;
    this.result = result;
  }

  message(message: Api.Message) {
    Object.assign(this, replyIds(message));
    this.start('context', this.rootId ? 'cached_unverified' : 'no_header');
  }

  root(id: number, groupId: string, root?: Api.Message) {
    this.rootId = id;
    if (!root) this.result = this.parentId && this.parentId !== id ? 'thread_missing' : 'parent_missing';
    else if (!root.peerId || utils.getPeerId(root.peerId) !== groupId) this.result = 'wrong_peer';
    else if (root.id !== id) this.result = 'wrong_id';
    else if (excludesCapture(root)) this.result = 'protected';
    else if (root.chat instanceof Api.ChannelForbidden || (root.chat && 'left' in root.chat && root.chat.left)) this.result = 'not_readable';
    else this.result = 'origin_unverified';
  }

  failed(error: unknown, fallback: string) {
    const name = rpcErrorName(error);
    if (safeNames.has(name) || /^FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_\d{1,10}$/.test(name)) this.rpc = name;
    if (error instanceof Error && error.message === 'TIMEOUT') this.rpc = 'TIMEOUT';
    this.result = fallback;
  }
}
