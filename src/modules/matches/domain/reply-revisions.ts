import type { PendingReply, Reply } from '../ports/history.ts';

// A buffered edit's PTS and reply header describe one event. Do not attach a
// previous parent to a newer standalone message or let a delayed update win.
export function mergePendingEdit(current: Reply, incoming: Reply) {
  if (!incoming.edited || (current.editPts != null && (incoming.editPts == null || incoming.editPts <= current.editPts))) return;
  current.edited = true;
  current.editPts = incoming.editPts;
  if (incoming.parentId == null) delete current.parentId;
  else current.parentId = incoming.parentId;
  if (incoming.rootId == null) delete current.rootId;
  else current.rootId = incoming.rootId;
}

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
