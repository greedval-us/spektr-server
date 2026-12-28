import type { CaptureMessage } from '../../capture/domain/policy.ts';
import type { MatchInput } from '../../rules/domain/rule.ts';

// Telegram post and comment IDs use positive signed 32-bit integers.
export const maxTelegramMessageId = 0x7fffffff;
export function isTelegramMessageId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= maxTelegramMessageId;
}

export type Discussion = {
  channelId: string; postId: string; discussionChatId: string; rootId: string; protectedSource?: boolean;
};

// Collection requires a publication time. Stored links from earlier versions do not.
export type DiscussionOrigin = Discussion & { postDate: number };

export type IncomingMessage = CaptureMessage & MatchInput & {
  liveEdit?: boolean;
  messageId: string;
  text: string;
  sentAt: Date;
  details?: {
    discussion?: (Discussion & { postUrl?: string; commentUrl?: string }) | null;
    editedAt?: string | null;
    editPts?: number;
    protectedContent?: boolean;
    ttlSeconds?: number | null;
    media?: { type?: string; ttlSeconds?: number | null } | null;
  };
};
