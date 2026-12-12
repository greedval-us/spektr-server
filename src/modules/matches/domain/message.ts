import type { CaptureMessage } from '../../capture/domain/policy.ts';
import type { MatchInput } from '../../rules/domain/rule.ts';

// Telegram post and comment IDs use positive signed 32-bit integers.
export function isTelegramMessageId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export type Discussion = {
  channelId: string; postId: string; discussionChatId: string; rootId: string; protectedSource?: boolean;
};

export type IncomingMessage = CaptureMessage & MatchInput & {
  messageId: string;
  text: string;
  sentAt: Date;
  details?: {
    discussion?: (Discussion & { postUrl?: string; commentUrl?: string }) | null;
    protectedContent?: boolean;
    ttlSeconds?: number | null;
    media?: { type?: string; ttlSeconds?: number | null } | null;
  };
};
