import type { Pool } from 'pg';
import { isTelegramMessageId, type Discussion } from '../../domain/message.ts';

export function conversationOrigin(pool: Pool) {
  return async (id: string) => {
    const { rows: [row] } = await pool.query<{
      account: string; userId: string; avatarSender: string | null; chatId: string; anchor: string;
      discussion: Discussion | null;
    }>(`SELECT account, message_details->>'sessionUserId' AS "userId", chat_id::text AS "chatId",
        coalesce(message_details#>>'{sender,id}', sender_id::text) AS "avatarSender",
        message_id::text AS anchor, message_details->'discussion' AS discussion
      FROM visible_captured_messages c WHERE id=$1 AND chat_id<0
      AND EXISTS (SELECT FROM message_matches WHERE captured_message_id=c.id)`, [id]);
    if (!row) return;
    const root = Number(row.discussion?.rootId);
    return { ...row, anchor: Number(row.anchor), root: isTelegramMessageId(root) ? root : 0 };
  };
}
