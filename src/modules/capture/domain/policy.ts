import type { PolicyRow } from './capture.ts';

export type CaptureMessage = {
  account: string; chatId: string;
  details?: { sessionUserId?: string; discussion?: { channelId: string } | null };
};
type FilterRule = { collectionId?: string | null; priority: number };
export type MatchRules<M, Match> = (
  message: M, allows?: (rule: FilterRule) => boolean, collectionId?: string | null, minPriority?: number,
) => Match[];

// Resolve by Telegram identity as well as session name. An account name can be reused.
export function createCapturePolicy(rows: readonly PolicyRow[]) {
  const key = (account: string, userId: string, chatId: string) => account + ':' + userId + ':' + chatId;
  const settings = new Map(rows.map(row => [key(row.account, row.userId, row.chatId), row]));
  const lookup = (account: string, userId: string | undefined, chatId: string) =>
    userId ? settings.get(key(account, userId, chatId)) : undefined;
  function allows(policy: PolicyRow | undefined, rule: FilterRule) {
    return !policy || (policy.collectionId === rule.collectionId && rule.priority >= (policy.minPriority ?? 0));
  }
  return {
    canRead: (account: string, userId: string, chatId: string) => !lookup(account, userId, chatId)?.paused,
    match<M extends CaptureMessage, Match>(message: M, matchRules: MatchRules<M, Match>): Match[] | null {
      const { account, chatId, details } = message;
      const userId = details?.sessionUserId;
      const chat = lookup(account, userId, chatId);
      const channel = details?.discussion ? lookup(account, userId, details.discussion.channelId) : undefined;
      if (chat?.paused || channel?.paused) return null;
      if (!chat && !channel) return matchRules(message);
      // A comment can be observed via both its group and the linked channel.
      if (chat && channel && chat.collectionId !== channel.collectionId) return [];
      return matchRules(message, rule => allows(chat, rule) && allows(channel, rule),
        chat?.collectionId ?? channel?.collectionId, Math.max(chat?.minPriority ?? 0, channel?.minPriority ?? 0));
    },
  };
}
