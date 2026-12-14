// Keep the displayed names and the SQL sort expressions identical.
export const chatTitle = `coalesce(nullif(message_details#>>'{chat,title}', ''), '@' || nullif(message_details#>>'{chat,username}', ''),
  chat_id::text)`;
export const sender = `coalesce(nullif(concat_ws(' ', nullif(message_details#>>'{sender,firstName}', ''),
  nullif(message_details#>>'{sender,lastName}', '')), ''), nullif(message_details#>>'{sender,title}', ''),
  nullif(message_details->>'postAuthor', ''), '@' || nullif(message_details#>>'{sender,username}', ''),
  message_details#>>'{sender,id}', sender_id::text, '')`;

export function detectionTime(id: string) {
  return `(SELECT min(a.created_at) FROM workspace_alerts a WHERE a.capture_id=${id} AND a.event='match')`;
}

function orderKey(field: string, ascending: boolean) {
  const missing = ascending ? '1000000000000000000' : '-1000000000000000000';
  switch (field) {
    case 'sentAt': return 'extract(epoch FROM sent_at)';
    case 'detectedAt': return `coalesce(extract(epoch FROM ${detectionTime('s.id')}), ${missing})`;
    case 'priority': return 'priority';
    case 'senderId': return `coalesce(sender_id, ${ascending ? '9223372036854775807' : '0'})`;
    case 'sender': return `lower(${sender} COLLATE pg_catalog.pg_c_utf8)`;
    case 'chatTitle': return `lower(${chatTitle} COLLATE pg_catalog.pg_c_utf8)`;
    case 'kind': return 'kind';
    case 'count': return '(SELECT count(*) FROM message_matches m WHERE m.captured_message_id=s.id)';
    case 'viewed': return 'EXISTS (SELECT FROM match_views v WHERE v.viewer=$7 AND v.captured_message_id=s.id)::int';
    default: return 's.id';
  }
}

// Compare the primary key and capture ID in the same direction. The cursor
// stores both as strings to retain bigint and microsecond precision over IPC.
export function feedOrder(field: string, ascending: boolean, source: string) {
  const direction = ascending ? 'ASC' : 'DESC';
  const order = `sort_key ${direction}, id ${direction}`;
  const cast = ['sender', 'chatTitle', 'kind'].includes(field) ? 'text' : 'numeric';
  const boundary = field ? `(($5::jsonb->>1)::${cast}, ($5::jsonb->>0)::bigint)` : '($5::bigint, $5::bigint)';
  const query = `SELECT id, sort_key FROM (
    SELECT s.id, ${orderKey(field, ascending)} AS sort_key FROM ${source}
  ) ranked WHERE $5::text IS NULL OR (sort_key,id) ${ascending ? '>' : '<'} ${boundary}
  ORDER BY ${order} LIMIT $6`;
  return { order, query };
}
