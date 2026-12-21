import type { Pool } from 'pg';
import { isTelegramMessageId } from '../../domain/message.ts';

export function conversationOrigin(pool: Pool) {
  return async (id: string) => {
    const { rows: [row] } = await pool.query<{
      account: string; userId: string; avatarSender: string | null; chatId: string; anchor: string; root: string | null;
    }>(`SELECT account, message_details->>'sessionUserId' AS "userId", chat_id::text AS "chatId",
        coalesce(message_details#>>'{sender,id}', sender_id::text) AS "avatarSender",
        message_id::text AS anchor, message_details#>>'{discussion,rootId}' AS root
      FROM captured_messages c WHERE id=$1 AND chat_id<0
      AND EXISTS (SELECT FROM message_matches WHERE captured_message_id=c.id)`, [id]);
    if (!row) return;
    const root = Number(row.root);
    return { ...row, anchor: Number(row.anchor), root: isTelegramMessageId(root) ? root : 0 };
  };
}
