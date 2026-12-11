-- Keep historical rows in place. Index only observations carrying an actual
-- restriction, so checking a capture and its referenced sources stays cheap.
CREATE INDEX captured_messages_restricted_source_idx
    ON captured_messages ((chat_id::text), (message_id::text))
    WHERE message_details->>'protectedContent' = 'true'
       OR coalesce(message_details->>'ttlSeconds', '0') <> '0'
       OR coalesce(message_details#>>'{media,ttlSeconds}', '0') <> '0';

CREATE VIEW visible_captured_messages AS
SELECT c.* FROM captured_messages c
WHERE NOT EXISTS (
    SELECT FROM (VALUES
        (c.chat_id::text, c.message_id::text),
        (c.message_details#>>'{discussion,channelId}', c.message_details#>>'{discussion,postId}'),
        (c.message_details#>>'{discussion,discussionChatId}', c.message_details#>>'{discussion,rootId}'),
        (coalesce(c.message_details#>>'{reply,peerId}', c.chat_id::text), c.message_details#>>'{reply,messageId}'),
        (c.chat_id::text, c.message_details#>>'{reply,topMessageId}'),
        (c.message_details#>>'{forward,fromId}', c.message_details#>>'{forward,messageId}')
    ) AS source(chat_id, message_id)
    JOIN captured_messages r ON r.chat_id::text = source.chat_id AND r.message_id::text = source.message_id
    WHERE (r.account = c.account OR r.message_details#>>'{chat,kind}' IN ('channel', 'supergroup', 'channel_or_supergroup'))
      AND (r.message_details->>'protectedContent' = 'true'
        OR coalesce(r.message_details->>'ttlSeconds', '0') <> '0'
        OR coalesce(r.message_details#>>'{media,ttlSeconds}', '0') <> '0')
);
