import { Api, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { createRootLoader } from './discussion-page.js';
import { safeError } from '../../../targets/infrastructure/telegram/group-errors.js';
import { dialogMembership } from '../../../targets/infrastructure/telegram/targets.js';
import { unreadTopicPage } from './unread-dialogs.js';
import { acknowledgeHistory } from './unread-receipts.js';

export { unreadDialogs } from './unread-dialogs.js';

// null means Telegram has established that we may no longer read this chat.
// A confirmed member without a timestamp starts at Telegram's inbox cursor.
async function joinedAt(entity, peer, invoke) {
  if (entity instanceof Api.Channel) {
    // The date on a full joined Channel is the current user's join date.
    if (entity.date > 0) return entity.date;
    const { participant } = await invoke(new Api.channels.GetParticipant({
      channel: utils.getInputChannel(peer), participant: new Api.InputPeerSelf(),
    }));
    if (!participant || participant instanceof Api.ChannelParticipantLeft || participant.left ||
        participant.bannedRights?.viewMessages) return null;
    return participant.date ?? 0;
  }
  if (entity.creator) return entity.date ?? 0;
  const { fullChat, users, chats } = await invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
  const current = chats.find(chat => chat instanceof Api.Chat && String(chat.id) === String(entity.id));
  if (!dialogMembership(current)) return null;
  const members = fullChat.participants;
  if (members instanceof Api.ChatParticipantsForbidden) return members.selfParticipant?.date ?? 0;
  const selfId = users.find(user => user.self)?.id;
  const participant = members.participants?.find(p => String(p.userId) === String(selfId));
  return participant ? participant.date ?? 0 : null;
}

export async function readUnreadPage(chat, { client, request, invoke, check, processMessage }) {
  const peer = utils.getInputPeer(chat.entity);
  if (chat.joinedAt === undefined) chat.joinedAt = await joinedAt(chat.entity, peer, invoke);
  if (chat.joinedAt === null) return [];
  if (chat.topics) return unreadTopicPage(chat, peer, invoke);
  const messages = await request(() => client.getMessages(peer, {
    reverse: true, minId: chat.cursor, maxId: chat.top + 1, limit: unreadSchedule.pageSize, replyTo: chat.topicId,
  }));
  let roots;
  const loadRoot = id => {
    roots ??= createRootLoader({ client, request }, { page: messages, peer, start: chat.joinedAt });
    return roots(id, chat.cursor);
  };
  let processedThrough = chat.cursor;
  let writeError;
  for (const message of messages) {
    check();
    if (message.id <= processedThrough || message.id > chat.top) continue;
    if (message instanceof Api.Message && !chat.entity.noforwards && message.date >= chat.joinedAt) {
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
      messages.every(m => m.date < chat.joinedAt)) {
    const [beforeJoin] = await request(() => client.getMessages(peer, { offsetDate: chat.joinedAt, limit: 1, replyTo: chat.topicId }));
    if (beforeJoin?.date < chat.joinedAt && beforeJoin.id > processedThrough) {
      processedThrough = Math.min(beforeJoin.id, chat.top);
    }
  }
  const progressed = processedThrough > chat.cursor;
  if (progressed) await acknowledgeHistory(invoke, peer, chat.topicId, processedThrough);
  if (writeError) throw writeError;
  return progressed && processedThrough < chat.top ? [{ ...chat, cursor: processedThrough }] : [];
}
