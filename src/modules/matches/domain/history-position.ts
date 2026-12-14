// Telegram uses positive IDs for forum topics. The ordinary timeline has no topic.
export const timelineTopic = 0;

export function historyKey(chatId: string, topicId = timelineTopic) {
  return chatId + ':' + topicId;
}

type Inbox = { topMessage: number; unreadCount: number; readInboxMaxId: number };
type Progress = { cursors: ReadonlyMap<string, number>; startedAt: number };

export function dialogRange(row: Inbox, key: string, progress?: Progress) {
  const { topMessage: top, unreadCount, readInboxMaxId } = row;
  if (!(top > 0)) return;
  const saved = progress?.cursors.get(key);
  if (saved !== undefined) return saved < top ? { cursor: saved, top } : undefined;

  // The inbox can only expand the initial window. It cannot skip newer messages.
  const unread = unreadCount > 0 && Number.isInteger(readInboxMaxId) && readInboxMaxId >= 0 && top > readInboxMaxId;
  if (!progress) return unread ? { cursor: readInboxMaxId, top } : undefined;
  return { cursor: unread ? readInboxMaxId : top, top, initialSince: progress.startedAt };
}
