import { isPublicUsername } from '../../../contracts/telegram.js';
import { type Discussion, isTelegramMessageId } from './message.ts';

// Shared with PostgreSQL. A marked channel ID includes -100 and at most 16 more digits.
export const channelPeer = /^-100[1-9][0-9]{0,15}$/;

export function validMessage(peerId: string, messageId: string): boolean {
  return typeof peerId === 'string' && channelPeer.test(peerId) && typeof messageId === 'string' &&
    /^[1-9]\d{0,9}$/.test(messageId) && isTelegramMessageId(Number(messageId));
}

export function telegramPost(peerId: string, messageId: string, username?: string | null): string {
  if (!validMessage(peerId, messageId)) return '';
  const path = isPublicUsername(username) ? username : 'c/' + peerId.slice('-100'.length);
  return `https://t.me/${path}/${messageId}`;
}

// Rebuild both URLs from identifiers. Stored links can be stale or untrusted.
export function discussionLinks(
  discussion: Pick<Discussion, 'channelId' | 'postId' | 'discussionChatId'> | null,
  chatId: string, messageId: string, username?: string | null,
) {
  const postUrl = discussion && discussion.discussionChatId === chatId
    ? telegramPost(discussion.channelId, discussion.postId, username) : '';
  const commentUrl = postUrl && validMessage(chatId, messageId) ? `${postUrl}?comment=${messageId}` : '';
  return { postUrl, commentUrl };
}
