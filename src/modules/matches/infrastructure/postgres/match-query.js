// @ts-check
import { matchKinds } from '../../../../config/telegram.js';
import { channelPeer } from '../../domain/telegram-links.ts';

export { channelPeer };

// Filter on one snapshot row, then retrieve every historical reason for each selected capture.
// The collection picker also reads the snapshots, including labels from deleted or renamed collections.
const captureText = 'capture_search_text(s.body,s.account,s.chat_id,s.sender_id,s.message_id,s.message_details)';
const reasonText = 'reason_search_text(r.value,r.matched_text,r.collection_name,r.comment)';

/** @param {string} search */
function selectPage(search, condition = '') {
  return `
    SELECT s.id FROM sources s
    WHERE ($2 = '' OR s.kind = $2) ${search} AND EXISTS (
      SELECT FROM message_matches r
      WHERE r.captured_message_id = s.id AND ($3 = '' OR r.collection_name = $3)
        AND ($4::integer IS NULL OR r.priority >= $4) ${condition}
    )
    ORDER BY s.id DESC LIMIT $6`;
}

/** @param {string} search @param {boolean} indexed */
function candidates(search, indexed) {
  if (!search) return selectPage("AND $1::text = ''");
  const pattern = 'LIKE lower($1 COLLATE pg_catalog.pg_c_utf8)';
  // A literal newline can span the boundary between a message and its reason.
  // With no usable trigram, keep the single newest-first traversal.
  if (!indexed || search.includes('\n') || !/[\p{L}\p{N}]{3}/u.test(search)) {
    return selectPage('', `AND (${captureText} || chr(10) || ${reasonText}) ${pattern}`);
  }
  // Keep the order and limit in each arm so common phrases can stop early.
  return `SELECT id FROM (
      (${selectPage('AND ' + captureText + ' ' + pattern)}) UNION
      (${selectPage('', 'AND ' + reasonText + ' ' + pattern)})
    ) matches ORDER BY id DESC LIMIT $6`;
}

// Only count UTF-8 payloads here. gRPC enforces the exact limit including
// headers, tags and the cursor. Stop even the size scan after the first
// oversized capture. octet_length can inspect toasted text without unpacking it.
const budgetedIds = `
  budget(position, bytes) AS (
    SELECT 0::bigint, 0::bigint
    UNION ALL
    SELECT p.position, b.bytes + octet_length(c.body) + (
      SELECT sum(octet_length(kind) + octet_length(value) + octet_length(coalesce(matched_text, ''))
        + octet_length(coalesce(collection_name, '')) + octet_length(coalesce(comment, '')))
      FROM message_matches WHERE captured_message_id = p.id)
    FROM budget b JOIN page p ON p.position = b.position + 1 JOIN captured_messages c ON c.id = p.id
    WHERE p.position < $6 AND b.bytes <= $9::bigint
  ), selected AS (
    SELECT id FROM page WHERE position <= (SELECT max(position) FROM budget WHERE bytes <= $9)
  )`;

/** @param {string} captureId */
function reasonsFor(captureId) {
  return `SELECT kind, value, coalesce(matched_text, '') AS "matchedText", priority,
      coalesce(collection_name, '') AS collection, coalesce(comment, '') AS comment
    FROM message_matches WHERE captured_message_id = ${captureId}
    ORDER BY priority DESC, kind, value, rule_id, collection_name, message_matches.comment, matched_text`;
}

export const declareReasons = 'DECLARE feed_reasons NO SCROLL CURSOR FOR ' + reasonsFor('$1');

/** @param {string} search */
export function pageQuery(search, indexed = true, headerOnly = false) {
  const selection = headerOnly ? 'selected AS (SELECT id FROM page WHERE position = 1)' : budgetedIds;
  const reasons = headerOnly ? "'[]'::json" : `(SELECT json_agg(reason) FROM (${reasonsFor('p.id')}) reason)`;
  const kind = `CASE WHEN jsonb_typeof(message_details->'discussion') = 'object'
        THEN '${matchKinds.comment}' ELSE '${matchKinds.message}' END AS kind`;
  return `
  WITH RECURSIVE collection_labels(name) AS (
    (SELECT collection_name FROM message_matches r JOIN visible_captured_messages c ON c.id=r.captured_message_id
     WHERE collection_name <> '' ORDER BY collection_name LIMIT 1)
    UNION ALL
    SELECT next_label.collection_name FROM collection_labels label CROSS JOIN LATERAL (
      SELECT collection_name FROM message_matches r JOIN visible_captured_messages c ON c.id=r.captured_message_id
      WHERE collection_name <> '' AND collection_name > label.name
      ORDER BY collection_name LIMIT 1
    ) next_label
  ), state AS (
    SELECT revision::text || '/' || last_id::text AS version FROM match_count_revisions WHERE viewer = ''
  ), sources AS NOT MATERIALIZED (
    SELECT c.*, ${kind} FROM visible_captured_messages c
    WHERE ($5::bigint IS NULL OR c.id < $5)
  ), page AS MATERIALIZED (
    SELECT id, row_number() OVER (ORDER BY id DESC) AS position FROM (${candidates(search, indexed)}) candidates
  ), ${selection}, details AS (
    SELECT c.*, ${kind},
      coalesce(nullif(message_details#>>'{chat,title}', ''), '@' || nullif(message_details#>>'{chat,username}', ''),
               chat_id::text) AS chat_title,
      coalesce(nullif(concat_ws(' ', nullif(message_details#>>'{sender,firstName}', ''),
                                     nullif(message_details#>>'{sender,lastName}', '')), ''),
               nullif(message_details#>>'{sender,title}', ''), nullif(message_details->>'postAuthor', ''),
               '@' || nullif(message_details#>>'{sender,username}', ''), message_details#>>'{sender,id}',
               sender_id::text, '') AS sender
    FROM selected JOIN captured_messages c USING (id)
  )
  SELECT version, (SELECT count(*) FROM page) > (SELECT count(*) FROM selected) AS has_more,
    to_regclass('captured_messages_search_idx') IS NOT NULL AND
    to_regclass('message_matches_search_idx') IS NOT NULL AS indexed,
    CASE WHEN version IS DISTINCT FROM $8::text
    THEN ARRAY(SELECT name FROM collection_labels ORDER BY name) END AS collections,
    coalesce((SELECT json_agg(json_build_object(
      'id', p.id::text, 'account', p.account, 'chatTitle', p.chat_title, 'sender', p.sender,
      'text', p.body, 'sentAt', p.sent_at, 'kind', p.kind, 'priority', p.priority,
      'chatId', p.chat_id::text, 'messageId', p.message_id::text,
      'chatKind', p.message_details#>>'{chat,kind}', 'discussion', p.message_details->'discussion',
      'viewed', CASE WHEN $7::text IS NOT NULL THEN EXISTS (
        SELECT FROM match_views v WHERE v.viewer = $7 AND v.captured_message_id = p.id
      ) END,
      'sourceKind', m.kind, 'sourceUsername', m.username,
      'reasons', ${reasons}
    ) ORDER BY p.id DESC) FROM details p
    LEFT JOIN telegram_memberships m ON m.account = p.account AND m.chat_id =
      CASE WHEN p.kind = '${matchKinds.message}' THEN p.chat_id
        WHEN p.message_details#>>'{discussion,channelId}' ~ '${channelPeer.source}'
          THEN (p.message_details#>>'{discussion,channelId}')::bigint END
    ), '[]') AS items FROM state`;
}
