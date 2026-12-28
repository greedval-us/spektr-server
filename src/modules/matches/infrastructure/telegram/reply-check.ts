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

// History can legitimately contain neighbours. A lookup by ID cannot.
// Reject ambiguous results without discarding valid siblings in the same batch.
export function indexReplies(rows: readonly unknown[], chatId: string, wanted: ReadonlySet<number>,
  { preview = false, history = false, rejected }: { preview?: boolean; history?: boolean; rejected?: Set<number> | undefined }) {
  const messages = new Map<number, Api.Message>();
  const seen = new Set<number>();
  let ambiguous = false;
  for (const row of rows) {
    // Teleproto maps empty slots in an ID lookup to undefined.
    if (row === undefined && !history) continue;
    if (!(row instanceof Api.Message || row instanceof Api.MessageService || row instanceof Api.MessageEmpty) ||
        !isTelegramMessageId(row.id)) {
      ambiguous = true;
      continue;
    }
    const valid = checkReplyAccess(row, chatId, preview);
    if (!wanted.has(row.id)) {
      if (!history || !row.peerId || utils.getPeerId(row.peerId) !== chatId) ambiguous = true;
      continue;
    }
    if (seen.has(row.id)) {
      messages.delete(row.id);
      rejected?.add(row.id);
      continue;
    }
    seen.add(row.id);
    if (row instanceof Api.MessageEmpty && (!row.peerId || utils.getPeerId(row.peerId) === chatId)) continue;
    if (valid && CommentWindow.validTimestamp(row.date)) messages.set(row.id, row);
    else rejected?.add(row.id);
  }
  if (ambiguous && rejected) for (const id of wanted) if (!messages.has(id)) rejected.add(id);
  return messages;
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
