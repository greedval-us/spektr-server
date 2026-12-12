// Resolve by Telegram identity as well as session name. An account name can be reused.
export function createCapturePolicy(rows) {
  const key = (account, userId, chatId) => account + ':' + userId + ':' + chatId;
  const settings = new Map(rows.map(row => [key(row.account, row.userId, row.chatId), row]));
  const lookup = (account, userId, chatId) => settings.get(key(account, userId, chatId));
  function allows(policy, rule) {
    return !policy || (policy.collectionId === rule.collectionId && rule.priority >= policy.minPriority);
  }
  return {
    canRead: (account, userId, chatId) => !lookup(account, userId, chatId)?.paused,
    match(message, matchRules) {
      const { account, chatId, details } = message;
      const userId = details?.sessionUserId;
      const chat = lookup(account, userId, chatId);
      const channel = details?.discussion && lookup(account, userId, details.discussion.channelId);
      if (chat?.paused || channel?.paused) return null;
      if (!chat && !channel) return matchRules(message);
      // A comment can be observed via both its group and the linked channel.
      if (chat && channel && chat.collectionId !== channel.collectionId) return [];
      return matchRules(message, rule => allows(chat, rule) && allows(channel, rule),
        chat?.collectionId ?? channel?.collectionId, Math.max(chat?.minPriority ?? 0, channel?.minPriority ?? 0));
    },
  };
}
