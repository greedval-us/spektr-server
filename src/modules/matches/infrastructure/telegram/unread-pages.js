// @ts-check
/** @import { Forum, Unread, ReadOptions } from './types.ts' */
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { Api, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { createRootLoader } from './discussion-page.js';
import { safeError } from '../../../../telegram/group-errors.js';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';
import { unreadTopicPage } from './unread-dialogs.js';
import { acknowledgeHistory } from './unread-receipts.js';

export { unreadDialogs } from './unread-dialogs.js';

// null means Telegram has established that we may no longer read this chat.
// A confirmed member without a timestamp starts at Telegram's inbox cursor.
/** @param {Api.Channel | Api.Chat} entity @param {Api.TypeInputPeer} peer @param {Invoke} invoke */
async function joinedAt(entity, peer, invoke) {
  if (entity instanceof Api.Channel) {
    // The date on a full joined Channel is the current user's join date.
    if (entity.date > 0) return entity.date;
    const { participant } = await invoke(new Api.channels.GetParticipant({
      channel: utils.getInputChannel(peer), participant: new Api.InputPeerSelf(),
    }));
    if (!participant || participant instanceof Api.ChannelParticipantLeft || ('left' in participant && participant.left) ||
        ('bannedRights' in participant && participant.bannedRights?.viewMessages)) return null;
    return 'date' in participant ? participant.date ?? 0 : 0;
  }
  if (entity.creator) return entity.date ?? 0;
  const { fullChat, users, chats } = await invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
  const current = chats.find(chat => chat instanceof Api.Chat && String(chat.id) === String(entity.id));
  if (!dialogMembership(current) || !('participants' in fullChat)) return null;
  const members = fullChat.participants;
  if (members instanceof Api.ChatParticipantsForbidden) {
    return members.selfParticipant && 'date' in members.selfParticipant ? members.selfParticipant.date ?? 0 : 0;
  }
  const selfId = users.find(user => 'self' in user && user.self)?.id;
  const participant = members.participants?.find(p => String(p.userId) === String(selfId));
  if (!participant) return null;
  return 'date' in participant ? participant.date ?? 0 : 0;
}

/** @param {Unread | Forum} chat @param {ReadOptions} options @returns {Promise<(Unread | Forum)[]>} */
export async function readUnreadPage(chat, { client, request, invoke, check, processMessage }) {
  const peer = utils.getInputPeer(chat.entity);
  if (chat.joinedAt === undefined) chat.joinedAt = await joinedAt(chat.entity, peer, invoke);
  const start = chat.joinedAt;
  if (start == null) return [];
  if (chat.topics) return unreadTopicPage(chat, peer, invoke);
  const topic = chat.topicId == null ? {} : { replyTo: chat.topicId };
  const messages = await request(() => client.getMessages(peer, {
    reverse: true, minId: chat.cursor, maxId: chat.top + 1, limit: unreadSchedule.pageSize, ...topic,
  }));
  /** @type {ReturnType<typeof createRootLoader> | undefined} */
  let roots;
  /** @param {number} id */
  const loadRoot = id => {
    roots ??= createRootLoader({ client, request }, { page: messages, peer, start });
    return roots(id, chat.cursor);
  };
  let processedThrough = chat.cursor;
  let writeError;
  for (const message of messages) {
    check();
    if (message.id <= processedThrough || message.id > chat.top) continue;
    if (message instanceof Api.Message && !chat.entity.noforwards && message.date >= start) {
      try {
        await processMessage(message, undefined, loadRoot);
      } catch (error) {
        writeError = safeError(error);
        if (writeError.code === 'RESOURCE_EXHAUSTED') throw writeError;
        break;
      }
    }
    processedThrough = message.id;
  }
  // Newly joined public groups can expose years of history behind the inbox
  // cursor. Seek directly to the last message strictly before the join date.
  if (processedThrough < chat.top && messages.length === unreadSchedule.pageSize &&
      messages.every(m => m.date < start)) {
    const [beforeJoin] = await request(() => client.getMessages(peer, { offsetDate: start, limit: 1, ...topic }));
    if (beforeJoin && beforeJoin.date < start && beforeJoin.id > processedThrough) {
      processedThrough = Math.min(beforeJoin.id, chat.top);
    }
  }
  const progressed = processedThrough > chat.cursor;
  if (progressed) await acknowledgeHistory(invoke, peer, chat.topicId, processedThrough);
  if (writeError) throw writeError;
  return progressed && processedThrough < chat.top ? [{ ...chat, cursor: processedThrough }] : [];
}
