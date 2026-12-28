import { Api, utils } from 'teleproto';
import type { ReplyCheck, ReplyIds, RootFailure } from '../../ports/history.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { CommentWindow } from '../../domain/comment-window.ts';
import { discussionRootId } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';
import { GroupOperationError, rpcErrorName } from '../../../../telegram/group-errors.js';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';

// Never persist exception text, peer access hashes, message content or invite links.
const safeNames = new Set(['CHANNEL_PRIVATE', 'CHAT_FORBIDDEN', 'USER_NOT_PARTICIPANT', 'CHANNEL_INVALID',
  'MSG_ID_INVALID', 'TOPIC_ID_INVALID', 'PEER_ID_INVALID', 'CHAT_ID_INVALID', 'USER_BANNED_IN_CHANNEL',
  'INVITE_HASH_INVALID', 'INVITE_HASH_EXPIRED', 'TIMEOUT', 'RPC_CALL_FAIL', 'RPC_ERROR', 'INTERNAL', 'AUTH_KEY_UNREGISTERED']);

// A fresh denial supersedes the dialog snapshot. Filtering it out as a missing
// message would allow another history RPC and could silently retire an edit.
function checkReplyAccess(message: unknown, chatId: string, preview: boolean): message is Api.Message {
  if (!(message instanceof Api.Message) || !message.peerId || utils.getPeerId(message.peerId) !== chatId) return false;
  const chat = message.chat;
  if (!chat) return true;
  if (utils.getPeerId(chat) !== chatId) return false;
  if (chat instanceof Api.ChannelForbidden || chat instanceof Api.ChatForbidden ||
      ('bannedRights' in chat && chat.bannedRights?.viewMessages) || (!preview && !dialogMembership(chat))) {
    throw new GroupOperationError('PERMISSION_DENIED');
  }
  return chat instanceof Api.Channel || chat instanceof Api.Chat;
}

export function matchesReplyChat(message: unknown, chatId: string, preview = false): message is Api.Message {
  return checkReplyAccess(message, chatId, preview) && CommentWindow.validTimestamp(message.date);
}

export function replyIds(message: Api.Message): ReplyIds {
  const header = message.replyTo;
  if (!(header instanceof Api.MessageReplyHeader) || !message.peerId) return {};
  const rootId = discussionRootId(message, utils.getPeerId(message.peerId));
  if (!rootId) return {};
  const parentId = header.replyToMsgId;
  return { ...(isTelegramMessageId(parentId) && parentId < message.id && { parentId }), rootId };
}

export class ReplyInspection implements ReplyCheck {
  #rootMissing = false;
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

  root(id: number, groupId: string, root?: Api.Message, preview = false) {
    this.rootId = id;
    this.#rootMissing = !root;
    if (!root) this.result = this.parentId && this.parentId !== id ? 'thread_missing' : 'parent_missing';
    else if (!checkReplyAccess(root, groupId, preview)) this.result = 'wrong_peer';
    else if (root.id !== id) this.result = 'wrong_id';
    else if (excludesCapture(root)) this.result = 'protected';
    else this.result = 'origin_unverified';
  }

  unresolved(): RootFailure | 'access' {
    if (this.result === 'protected') return 'root_restricted';
    if (this.result === 'not_readable') return 'access';
    return this.#rootMissing ? 'root_missing' : 'root_unverified';
  }

  failed(error: unknown, fallback: string) {
    const name = rpcErrorName(error);
    if (safeNames.has(name) || /^FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_\d{1,10}$/.test(name)) this.rpc = name;
    if (error instanceof Error && error.message === 'TIMEOUT') this.rpc = 'TIMEOUT';
    this.result = fallback;
  }
}
