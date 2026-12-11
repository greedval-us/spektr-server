import { matchKinds, telegramPages } from '../config/telegram.js';
import { failure } from '../errors.js';
import { isPositiveId, isRulePriority } from '../validation.js';

// Common JS/PostgreSQL syntax. The -100 prefix plus at most 16 digits fits bigint.
const channelPeer = /^-100[1-9][0-9]{0,15}$/;

function invalidArgument() {
  throw failure('INVALID_ARGUMENT', 'Invalid match feed request');
}

function text(value) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) invalidArgument();
  return value;
}

function parameters({ search = '', kind = '', collection = '', minPriority = '', beforeId = '', limit = 0 }) {
  if (kind !== '' && !Object.values(matchKinds).includes(kind)) invalidArgument();
  if (!Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) invalidArgument();
  if (beforeId !== '' && !isPositiveId(beforeId)) invalidArgument();
  if (minPriority !== '' && (typeof minPriority !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(minPriority) ||
      !isRulePriority(Number(minPriority)))) invalidArgument();
  return [text(search).trim(), kind, text(collection), minPriority || null, beforeId || null, (limit || telegramPages.defaultSize) + 1];
}

function telegramPost(peerId, messageId, username) {
  if (typeof peerId !== 'string' || !channelPeer.test(peerId) ||
      typeof messageId !== 'string' || !/^[1-9]\d{0,9}$/.test(messageId) || Number(messageId) > 2147483647) return '';
  const path = typeof username === 'string' && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username)
    ? username : 'c/' + peerId.slice('-100'.length);
  return `https://t.me/${path}/${messageId}`;
}

function feedItem({ chatId, messageId, chatKind, sourceUsername, sourceKind, discussion, sentAt, viewed, ...item }) {
  let postUrl = '';
  let commentUrl = '';
  if (item.kind === matchKinds.comment) {
    if (discussion.discussionChatId === chatId) {
      postUrl = telegramPost(discussion.channelId, discussion.postId, sourceUsername);
      if (postUrl && telegramPost(chatId, messageId)) commentUrl = `${postUrl}?comment=${messageId}`;
    }
  } else if (['channel', 'supergroup', 'channel_or_supergroup'].includes(chatKind) || sourceKind === 'channel' || sourceUsername) {
    postUrl = telegramPost(chatId, messageId, sourceUsername);
  }
  if (viewed != null) item.viewed = viewed;
  return { ...item, sentAt: new Date(sentAt).toISOString(), postUrl, commentUrl };
}

// Filter on one snapshot row, then retrieve every historical reason for each selected capture.
// The collection picker also reads the snapshots, including labels from deleted or renamed collections.
const pageQuery = `
  WITH RECURSIVE collection_labels(name) AS (
    (SELECT collection_name FROM message_matches r JOIN visible_captured_messages c ON c.id=r.captured_message_id
     WHERE collection_name <> '' ORDER BY collection_name LIMIT 1)
    UNION ALL
    SELECT next_label.collection_name FROM collection_labels label CROSS JOIN LATERAL (
      SELECT collection_name FROM message_matches r JOIN visible_captured_messages c ON c.id=r.captured_message_id
      WHERE collection_name <> '' AND collection_name > label.name
      ORDER BY collection_name LIMIT 1
    ) next_label
  ), sources AS (
    SELECT c.*,
      CASE WHEN jsonb_typeof(message_details->'discussion') = 'object'
        THEN '${matchKinds.comment}' ELSE '${matchKinds.message}' END AS kind,
      coalesce(nullif(message_details#>>'{chat,title}', ''), '@' || nullif(message_details#>>'{chat,username}', ''),
               chat_id::text) AS chat_title,
      coalesce(nullif(concat_ws(' ', nullif(message_details#>>'{sender,firstName}', ''),
                                     nullif(message_details#>>'{sender,lastName}', '')), ''),
               nullif(message_details#>>'{sender,title}', ''), nullif(message_details->>'postAuthor', ''),
               '@' || nullif(message_details#>>'{sender,username}', ''), message_details#>>'{sender,id}',
               sender_id::text, '') AS sender
    FROM visible_captured_messages c
    WHERE ($5::bigint IS NULL OR c.id < $5)
  ), page AS (
    SELECT s.* FROM sources s
    WHERE ($2 = '' OR s.kind = $2) AND EXISTS (
      SELECT FROM message_matches r
      WHERE r.captured_message_id = s.id AND ($3 = '' OR r.collection_name = $3)
        AND ($4::integer IS NULL OR r.priority >= $4)
        AND ($1 = '' OR strpos(lower(concat_ws(chr(10), s.body, s.account, s.chat_title, s.sender,
            s.chat_id, s.sender_id, s.message_id, s.message_details#>>'{sender,id}', s.message_details->>'postAuthor',
            '@' || (s.message_details#>>'{chat,username}'), '@' || (s.message_details#>>'{sender,username}'),
            s.message_details#>>'{discussion,channelId}', s.message_details#>>'{discussion,postUrl}',
            s.message_details#>>'{discussion,commentUrl}', r.value, r.matched_text, r.collection_name, r.comment)
            COLLATE pg_catalog.pg_c_utf8), lower($1 COLLATE pg_catalog.pg_c_utf8)) > 0)
    )
    ORDER BY s.id DESC LIMIT $6
  )
  SELECT ARRAY(SELECT name FROM collection_labels ORDER BY name) AS collections,
    coalesce((SELECT json_agg(json_build_object(
      'id', p.id::text, 'account', p.account, 'chatTitle', p.chat_title, 'sender', p.sender,
      'text', p.body, 'sentAt', p.sent_at, 'kind', p.kind, 'priority', p.priority,
      'chatId', p.chat_id::text, 'messageId', p.message_id::text,
      'chatKind', p.message_details#>>'{chat,kind}', 'discussion', p.message_details->'discussion',
      'viewed', CASE WHEN $7::text IS NOT NULL THEN EXISTS (
        SELECT FROM match_views v WHERE v.viewer = $7 AND v.captured_message_id = p.id
      ) END,
      'sourceKind', m.kind, 'sourceUsername', m.username,
      'reasons', (SELECT json_agg(json_build_object('kind', kind, 'value', value,
          'matchedText', coalesce(matched_text, ''), 'priority', priority,
          'collection', coalesce(collection_name, ''), 'comment', coalesce(comment, ''))
          ORDER BY priority DESC, kind, value, rule_id, collection_name, comment, matched_text)
        FROM message_matches WHERE captured_message_id = p.id)
    ) ORDER BY p.id DESC) FROM page p LEFT JOIN telegram_memberships m ON m.account = p.account AND m.chat_id =
      CASE WHEN p.kind = '${matchKinds.message}' THEN p.chat_id
        WHEN p.message_details#>>'{discussion,channelId}' ~ '${channelPeer.source}'
          THEN (p.message_details#>>'{discussion,channelId}')::bigint END
    ), '[]') AS items`;

export function createMatchFeed(pool) {
  return {
    async list(request = {}, viewer) {
      const params = parameters(request);
      const { rows: [page] } = await pool.query(pageQuery, [...params, viewer ?? null]);
      const limit = request.limit || telegramPages.defaultSize;
      const items = page.items.slice(0, limit).map(feedItem);
      return { items, nextBeforeId: page.items.length > limit ? items.at(-1).id : '', collections: page.collections };
    },
  };
}
