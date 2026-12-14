// @ts-check
import { transaction } from '../../../../db/pool.js';
import { failure } from '../../../../errors.js';

/**
 * @param {import('pg').Pool} pool
 * @param {import('../../domain/message.ts').IncomingMessage} message
 * @param {import('../../../rules/domain/rule.ts').RuleMatch[]} matches
 */
export async function saveMatches(pool, message, matches) {
  if (message.details?.protectedContent || message.details?.ttlSeconds || message.details?.media?.ttlSeconds) return;
  const discussion = message.details?.discussion;
  const hasDiscussion = discussion != null && typeof discussion === 'object' && !Array.isArray(discussion);
  if (!matches.length) {
    if (message.liveEdit && message.details?.editedAt) {
      await pool.query(`UPDATE captured_messages SET message_details=coalesce(message_details,'{}') ||
          jsonb_build_object('unmatchedEdit',$4::text)
        WHERE account=$1 AND chat_id=$2 AND message_id=$3 AND sent_at=$5
          AND sender_id IS NOT DISTINCT FROM $6::bigint
          AND coalesce(message_details->>'unmatchedEdit',message_details->>'editedAt','') < $4::text`,
      [message.account, message.chatId, message.messageId, message.details.editedAt, message.sentAt, message.senderId]);
    }
    if (hasDiscussion) {
      await pool.query(`
        UPDATE captured_messages
        SET message_details = coalesce(message_details, '{}'::jsonb) || jsonb_build_object('discussion', $4::jsonb)
        WHERE account = $1 AND chat_id = $2 AND message_id = $3
          AND message_details->'discussion' IS DISTINCT FROM $4::jsonb`, [
        message.account, message.chatId, message.messageId, JSON.stringify(discussion),
      ]);
    }
    return;
  }
  const details = message.details == null ? null : JSON.stringify(message.details);
  await transaction(pool, async client => {
    // Preserve the first text and sender. A later scan can still identify
    // the discussion, but evidence must describe exactly the stored snapshot.
    /** @type {{rows: {id:string, same_snapshot:boolean}[]}} */
    const observation = await client.query(`
      INSERT INTO captured_messages (account, chat_id, message_id, sender_id, body, sent_at, message_details)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      ON CONFLICT (account, chat_id, message_id) DO UPDATE SET message_details = CASE
        WHEN jsonb_typeof(EXCLUDED.message_details->'discussion') = 'object'
          THEN coalesce(captured_messages.message_details, '{}'::jsonb)
               || jsonb_build_object('discussion', EXCLUDED.message_details->'discussion')
        ELSE captured_messages.message_details
      END
      RETURNING id, body = $5 AND sender_id IS NOT DISTINCT FROM $4::bigint AS same_snapshot`, [
      message.account, message.chatId, message.messageId,
      message.senderId, message.text, message.sentAt, details,
    ]);
    const [snapshot] = observation.rows;
    if (!snapshot) throw failure('INTERNAL');
    const { id, same_snapshot } = snapshot;
    if (same_snapshot && message.details?.editedAt) {
      await client.query(`UPDATE captured_messages SET message_details=(message_details - 'unmatchedEdit') ||
        jsonb_build_object('editedAt',$2::text) WHERE id=$1 AND
        coalesce(message_details->>'unmatchedEdit',message_details->>'editedAt','') < $2::text`, [id, message.details.editedAt]);
    }
    if (!same_snapshot) {
      // The upsert holds the row lock. Older history must never undo a newer live edit.
      const editedAt = message.details?.editedAt;
      if (!editedAt) return;
      const newer = await client.query(`SELECT id FROM captured_messages WHERE id=$1
        AND sender_id IS NOT DISTINCT FROM $2::bigint AND sent_at=$3
        AND coalesce((message_details->>'unmatchedEdit')::timestamptz,(message_details->>'editedAt')::timestamptz, '-infinity') < $4::timestamptz`,
      [id, message.senderId, message.sentAt, editedAt]);
      if (!newer.rowCount) return;
      await client.query(`INSERT INTO match_originals(capture_id,body,reasons)
        SELECT id,body,(SELECT jsonb_agg(m) FROM message_matches m WHERE captured_message_id=$1)
        FROM captured_messages WHERE id=$1 ON CONFLICT DO NOTHING`, [id]);
      await client.query('DELETE FROM message_matches WHERE captured_message_id=$1', [id]);
      await client.query(`UPDATE captured_messages SET body=$2,priority=0,
        message_details=(coalesce(message_details,'{}') - 'unmatchedEdit') || $3::jsonb WHERE id=$1`, [id, message.text, details]);
    }
    await client.query(`
      WITH incoming AS (
        SELECT rule.*, CASE WHEN "ruleId" IS NULL THEN value END AS legacy_value
        FROM jsonb_to_recordset($2::jsonb) AS rule(
          kind text, value text, priority integer, "ruleId" bigint,
          "collectionId" bigint, "collectionName" text, comment text, "matchedText" text
        )
      ), added AS (
        INSERT INTO message_matches (
          captured_message_id, kind, value, priority, rule_id, collection_id, collection_name, comment, matched_text
        )
        SELECT DISTINCT ON (kind, "ruleId", legacy_value)
          $1, kind, value, priority, "ruleId", "collectionId", "collectionName", comment, "matchedText"
        FROM incoming AS rule
        WHERE NOT EXISTS (
          SELECT 1 FROM message_matches m
          WHERE m.captured_message_id = $1 AND m.kind = rule.kind AND (
            m.rule_id = rule."ruleId" OR
            ((m.rule_id IS NULL OR rule."ruleId" IS NULL) AND m.value = rule.value)
          )
        )
        ORDER BY kind, "ruleId", legacy_value, priority DESC
        RETURNING priority
      )
      UPDATE captured_messages
      SET priority = greatest(priority, (SELECT max(priority) FROM added))
      WHERE id = $1 AND EXISTS (SELECT 1 FROM added)`, [id, JSON.stringify(matches)]);
  });
}
