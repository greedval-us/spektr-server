import type { PendingReply } from '../ports/history.ts';

// A batch belongs to one Telegram identity. Message numbers are local to a chat.
// Revisions are PostgreSQL bigint values and must not pass through Number.
export function latestReplies(rows: PendingReply[]) {
  const selected = new Map<string, PendingReply>();
  for (const row of rows) {
    const key = row.chatId + ':' + row.messageId;
    const current = selected.get(key);
    if (!current || BigInt(row.revision) > BigInt(current.revision)) selected.set(key, row);
  }
  return [...selected.values()];
}
