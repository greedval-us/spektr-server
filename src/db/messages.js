import { transaction } from './pool.js';

export async function saveMatches(pool, message, matches) {
  if (!matches.length) return;
  const details = message.details == null ? null : JSON.stringify(message.details);
  await transaction(pool, async client => {
    // The upsert locks this observation until COMMIT. Concurrent redeliveries
    // compare snapshots only after the first writer has committed.
    const observation = await client.query(`
      INSERT INTO captured_messages (account, chat_id, message_id, sender_id, body, sent_at, message_details)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      ON CONFLICT (account, chat_id, message_id) DO UPDATE SET account = EXCLUDED.account
      RETURNING id`, [
      message.account, message.chatId, message.messageId,
      message.senderId, message.text, message.sentAt, details,
    ]);
    const id = observation.rows[0].id;
    await client.query(`
      WITH added AS (
        INSERT INTO message_matches (captured_message_id, kind, value, priority)
        SELECT $1, rule.kind, rule.value, max(rule.priority)
        FROM jsonb_to_recordset($2::jsonb) AS rule(kind text, value text, priority integer)
        WHERE NOT EXISTS (
          SELECT 1 FROM message_matches m
          WHERE m.captured_message_id = $1 AND m.kind = rule.kind AND m.value = rule.value
        )
        GROUP BY rule.kind, rule.value
        RETURNING priority
      )
      UPDATE captured_messages
      SET priority = greatest(priority, (SELECT max(priority) FROM added))
      WHERE id = $1 AND EXISTS (SELECT 1 FROM added)`, [id, JSON.stringify(matches)]);
  });
}
