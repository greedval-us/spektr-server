import type { PoolClient } from 'pg';

type Snapshot = { id: string; slot: number; same_snapshot: boolean };
export type Evidence = { id: string; reasons: string };

// Return the source index explicitly. Neither RETURNING order nor JS numbers
// are safe ways to associate a bigint capture ID with its rule evidence.
export async function storeSnapshots(client: PoolClient, payloads: string[]) {
  const { rows } = await client.query<Snapshot>(`
    WITH incoming AS (
      SELECT pos::int - 1 AS slot, item.*
      FROM unnest($1::jsonb[]) WITH ORDINALITY AS source(data, pos)
      CROSS JOIN LATERAL jsonb_to_record(data) AS item(
        account text, chat_id bigint, message_id bigint, sender_id bigint,
        body text, sent_at timestamptz, details jsonb
      )
    ), captured AS (
      INSERT INTO captured_messages (account, chat_id, message_id, sender_id, body, sent_at, message_details)
      SELECT account, chat_id, message_id, sender_id, body, sent_at, details FROM incoming ORDER BY slot
      ON CONFLICT (account, chat_id, message_id) DO UPDATE SET message_details = CASE
        WHEN jsonb_typeof(EXCLUDED.message_details->'discussion') = 'object'
          THEN coalesce(captured_messages.message_details, '{}'::jsonb)
               || jsonb_build_object('discussion', EXCLUDED.message_details->'discussion')
        ELSE captured_messages.message_details
      END
      RETURNING id, account, chat_id, message_id, body, sender_id
    )
    SELECT c.id, i.slot, c.body = i.body AND c.sender_id IS NOT DISTINCT FROM i.sender_id AS same_snapshot
    FROM captured c JOIN incoming i USING (account, chat_id, message_id)
    ORDER BY i.slot`, [payloads]);
  return rows;
}

export async function storeEvidence(client: PoolClient, evidence: Evidence[]) {
  if (!evidence.length) return;
  await client.query(`
    WITH incoming AS (
      SELECT capture_id, rule.*, CASE WHEN "ruleId" IS NULL THEN value END AS legacy_value
      FROM unnest($1::bigint[], $2::jsonb[]) AS source(capture_id, reasons)
      CROSS JOIN LATERAL jsonb_to_recordset(reasons) AS rule(
        kind text, value text, priority integer, "ruleId" bigint,
        "collectionId" bigint, "collectionName" text, comment text, "matchedText" text
      )
    ), added AS (
      INSERT INTO message_matches (
        captured_message_id, kind, value, priority, rule_id, collection_id, collection_name, comment, matched_text
      )
      SELECT DISTINCT ON (capture_id, kind, "ruleId", legacy_value)
        capture_id, kind, value, priority, "ruleId", "collectionId", "collectionName", comment, "matchedText"
      FROM incoming AS rule
      WHERE NOT EXISTS (
        SELECT 1 FROM message_matches m
        WHERE m.captured_message_id = rule.capture_id AND m.kind = rule.kind AND (
          m.rule_id = rule."ruleId" OR
          ((m.rule_id IS NULL OR rule."ruleId" IS NULL) AND m.value = rule.value)
        )
      )
      ORDER BY capture_id, kind, "ruleId", legacy_value, priority DESC
      RETURNING captured_message_id, priority
    )
    UPDATE captured_messages c SET priority = greatest(c.priority, a.highest)
    FROM (SELECT captured_message_id, max(priority) AS highest FROM added GROUP BY captured_message_id) a
    WHERE c.id = a.captured_message_id`, [evidence.map(row => row.id), evidence.map(row => row.reasons)]);
}
