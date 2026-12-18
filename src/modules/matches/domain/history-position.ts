// Telegram uses positive IDs for forum topics. The ordinary timeline has no topic.
export const timelineTopic = 0;

export function historyKey(chatId: string, topicId = timelineTopic) {
  return chatId + ':' + topicId;
}

// Telegram dates have second precision. The first second is inclusive.
export type MonitoringWindow = { startedAt: number; starts?: ReadonlyMap<string, number> };

export function monitoringStart(window: MonitoringWindow | undefined, chatId: string) {
  return Math.max(window?.startedAt ?? 0, window?.starts?.get(chatId) ?? 0);
}

type Inbox = { topMessage: number; unreadCount: number; readInboxMaxId: number };
type Progress = { cursors: ReadonlyMap<string, number>; startedAt: number };

export function dialogRange(row: Inbox, key: string, progress?: Progress) {
  const { topMessage: top, unreadCount, readInboxMaxId } = row;
  if (!(top > 0)) return;
  const saved = progress?.cursors.get(key);
  if (saved !== undefined) return saved < top ? { cursor: saved, top } : undefined;

  // A managed reader seeks by date. Only legacy readers follow the inbox marker.
  if (progress) return { cursor: 0, top, initialSince: progress.startedAt };
  const unread = unreadCount > 0 && Number.isInteger(readInboxMaxId) && readInboxMaxId >= 0 && top > readInboxMaxId;
  return unread ? { cursor: readInboxMaxId, top } : undefined;
}
